"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Differential-pair interactive routing on top of WaffleRouter's engine.
// The pair is routed as one centreline whose half width covers both traces
// (gap/2 + width); the traces are its parallel offsets at ±(gap + width)/2,
// so bends stay coupled with the correct inner/outer lengths. Breakouts from
// the start pads (or vias) to the coupled section are reported as uncoupled length.
globalThis.WaffleDiffPair = (() => {
  const RT = globalThis.WaffleRouter, C = RT.core;
  const {segmentDistance} = globalThis.WaffleGeometry;
  const now = typeof performance !== "undefined" && performance.now ? () => performance.now()
    : typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
  const finite = v => typeof v === "number" && Number.isFinite(v);
  const {simplify, pathLength, connector, fillet, isArcTrack} = C;
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

  // ------------------------------------------------------------ pair definitions
  // Declared pairs (rules / signals.js stages), the board's own list, then name matches from the one
  // recogniser (rules.js detectDiffPairs → net-intent.js), marked source "names": suggestions until the user
  // declares them (the route bar offers it, route-feel.js); routing one as a pair never declares it.
  const SUFFIX = [[/^(.*?)_P$/i, "_N"], [/^(.*?)_DP$/i, "_DN"], [/^(.*?)\+$/, "-"], [/^(.*?)P$/, "N"], [/^(.*?)_H$/i, "_L"]];
  function pairs(board, opts) {
    const out = [], seen = new Set();
    const R = globalThis.WaffleRules;
    if (R && typeof R.diffPairs === "function") {
      try {
        const ro = C.diffPairOpts ? C.diffPairOpts(opts) : (opts && (opts.project !== undefined || opts.rules !== undefined) ? {project:opts.project, rules:opts.rules} : undefined);
        for (const p of (ro ? R.diffPairs(board, ro) : R.diffPairs(board)) || []) {
          const pos = p.positive ?? p.p ?? p.netP ?? p.pos ?? p.plus, neg = p.negative ?? p.n ?? p.netN ?? p.neg ?? p.minus;
          if (pos && neg && !seen.has(pos) && !seen.has(neg)) { out.push({name:p.name || String(pos).replace(/[_+]?P?$/i, ""), positive:pos, negative:neg, source:"rules"}); seen.add(pos); seen.add(neg); }
        }
      } catch { /* fall back to naming */ }
    }
    for (const p of board.diffPairs || []) if (p && p.positive && p.negative && !seen.has(p.positive) && !seen.has(p.negative)) { out.push({name:p.name || p.positive, positive:p.positive, negative:p.negative, source:"board"}); seen.add(p.positive); seen.add(p.negative); }
    const nets = new Set();
    for (const i of board.items || []) { if (i.net) nets.add(i.net); for (const n of Object.values(i.pinNets || {})) if (n) nets.add(n); }
    if (R && typeof R.detectDiffPairs === "function") {
      try {
        for (const p of R.detectDiffPairs([...nets], out) || []) if (!seen.has(p.positive) && !seen.has(p.negative)) { out.push({...p, source:"names"}); seen.add(p.positive); seen.add(p.negative); }
        return out;
      } catch { /* the fallback below */ }
    }
    // Without rules.js (standalone router runners): net-intent.js, else the old suffix table (one release).
    const N = globalThis.WaffleNetIntent;
    if (N?.pairs) {
      for (const p of N.pairs([...nets], out)) if (!seen.has(p.positive) && !seen.has(p.negative)) { out.push({name:p.name, positive:p.positive, negative:p.negative, source:"names"}); seen.add(p.positive); seen.add(p.negative); }
      return out;
    }
    for (const n of nets) {
      if (seen.has(n)) continue;
      for (const [re, suffix] of SUFFIX) {
        const m = re.exec(n); if (!m) continue;
        const other = m[1] + (suffix.startsWith("_") && n[n.length - 2] === "_" ? suffix : suffix.replace(/^_/, n.includes("_") ? "_" : ""));
        const cand = [m[1] + suffix, other].find(x => nets.has(x) && x !== n && !seen.has(x));
        if (cand) { out.push({name:m[1], positive:n, negative:cand, source:"names"}); seen.add(n); seen.add(cand); break; }
      }
    }
    return out;
  }
  const pairIndex = (board, opts) => new Map(pairs(board, opts).flatMap(p => [[p.positive, p], [p.negative, p]]));
  function find(board, net, opts) {
    for (const p of pairs(board, opts)) if (p.positive === net || p.negative === net) return p;
    return null;
  }

  // ------------------------------------------------------------ geometry
  // Parallel offset with mitred joins: positive d is to the left of travel (x right, y down: -uy, ux).
  const offset = (pts, d) => C.offsetPolyline(pts, d);
  // Signed coupled-bend length difference: the left offset changes length by
  // -d * 2 tan(theta/2) at each left turn (+ at right turns).
  function bendSkew(pts, d) {
    let s = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const a = pts[i - 1], b = pts[i], c = pts[i + 1];
      const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
      const th = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
      s += -2 * d * Math.tan(th / 2);
    }
    return s;
  }
  function centreOf(W, f) {
    if (W.kind[f] === 0) return [(W.ax[f] + W.bx[f]) / 2, (W.ay[f] + W.by[f]) / 2];
    return [W.ax[f], W.ay[f]];
  }
  // True when a track endpoint pt does not touch any other same-net copper on layer li.
  function isOpenEndpoint(W, pt, li, net, selfOwner) {
    const m = C.candidates(W, pt[0], pt[1], pt[0], pt[1], 1e-3, li, li);
    for (let i = 0; i < m; i++) {
      const f = W.qb[i], o = W.own[f];
      if (o < 0 || o === selfOwner || W.net[f] !== net) continue;
      if (C.fdist(W, f, pt[0], pt[1], pt[0], pt[1]) <= 1e-4) return false;
    }
    return true;
  }
  // Pad, via, or open track-endpoint centres of each net nearest p, on the routing layer.
  function terminals(W, p, idP, idN, li, radius = 6, skip) {
    const m = C.candidates(W, p[0], p[1], p[0], p[1], radius, li, li), list = W.qb.slice(0, m);
    let bp = null, bn = null, dp = Infinity, dn = Infinity;
    const seenTrack = new Set();
    for (const f of list) {
      const n = W.net[f], o = W.own[f], rec = W.owners[o];
      if (n !== idP && n !== idN || !rec || (skip && skip.has(o))) continue;
      if (rec.kind === "pad" || rec.kind === "via") {
        const c = centreOf(W, f), d = dist(c, p);
        if (n === idP && d < dp) { dp = d; bp = {at:c, owner:o, kind:rec.kind}; }
        if (n === idN && d < dn) { dn = d; bn = {at:c, owner:o, kind:rec.kind}; }
      } else if (rec.kind === "track" && !seenTrack.has(o)) {
        seenTrack.add(o);
        const pts = rec.item?.points;
        if (!Array.isArray(pts) || pts.length < 2) continue;
        for (const e of [pts[0], pts[pts.length - 1]]) {
          const d = dist(e, p);
          if (d > radius) continue;
          if (!isOpenEndpoint(W, e, li, n, o)) continue;
          // Pads/vias win ties; an open track endpoint strictly closer than any pad/via wins.
          if (n === idP && d < dp - 1e-6) { dp = d; bp = {at:[e[0], e[1]], owner:o, kind:"track"}; }
          if (n === idN && d < dn - 1e-6) { dn = d; bn = {at:[e[0], e[1]], owner:o, kind:"track"}; }
        }
      }
    }
    return {P:bp, N:bn};
  }

  // ------------------------------------------------------------ size profiles (neck-down)
  // A leg's sizes along its centreline: base {width, gap} plus zones [{s0, s1, width, gap}]
  // in arc length. Between sizes the traces taper over a transition: "mitered" (a 45°
  // linear ramp), "rounded" (a cosine S-curve) or "step". The ramp always lies on the
  // wider side, so the copper never exceeds what was routed (and checked) there.
  const TRANSITIONS = ["mitered", "rounded", "step"];
  const TRANSITION_NAMES = {mitered:"Mitered transitions", rounded:"Rounded transitions", step:"Stepped transitions"};
  const STATUS_NAMES = {ok:"OK", pushed:"Pushed", blocked:"Blocked", violation:"Violation", shrink:"Auto-shrink", pair:"Pair gap violation"};
  function cumulative(pts) { const c = [0]; for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + dist(pts[i - 1], pts[i])); return c; }
  function pointAt(pts, cum, s) {
    let i = 1; while (i < pts.length - 1 && cum[i] < s) i++;
    const a = pts[i - 1], b = pts[i], L = cum[i] - cum[i - 1], t = L > 0 ? Math.max(0, Math.min(1, (s - cum[i - 1]) / L)) : 0;
    if (t >= 1) return [b[0], b[1]]; if (t <= 0) return [a[0], a[1]];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  // Sub-polyline between arc lengths s0 and s1.
  function slice(pts, s0, s1) {
    const cum = cumulative(pts), out = [pointAt(pts, cum, s0)];
    for (let i = 1; i < pts.length - 1; i++) if (cum[i] > s0 && cum[i] < s1) out.push(pts[i]);
    out.push(pointAt(pts, cum, s1));
    return out;
  }
  const ease = (t, style) => style === "rounded" ? (1 - Math.cos(Math.PI * t)) / 2 : t;
  const extentOf = z => z.gap / 2 + z.width;
  function rampLen(a, b, style) {
    const dd = Math.abs((a.gap + a.width) / 2 - (b.gap + b.width) / 2), dw = Math.abs(a.width - b.width);
    return style === "step" ? 1e-4 : Math.max(dd, dw / 2, 0.005) * (style === "rounded" ? 2.5 : 1);
  }
  function sizeProfile(centre, base, zones, style, steps) {
    const cum = cumulative(centre), total = cum[cum.length - 1];
    const Z = (zones || []).filter(z => z.s1 > z.s0 - 1e-9 && (Math.abs(z.width - base.width) > 1e-9 || Math.abs(z.gap - base.gap) > 1e-9))
      .map(z => ({...z, narrow:extentOf(z) <= extentOf(base) + 1e-12}));
    if (total <= 1e-12 || !Z.length) {
      const pts = centre.filter((p, i) => !i || dist(p, centre[i - 1]) > 1e-12);
      return {pts, d:pts.map(() => (base.gap + base.width) / 2), w:pts.map(() => base.width), zones:Z};
    }
    // Build piecewise-constant target segments over [0, total] (narrowest covering zone wins).
    const cuts = [0, total];
    for (const z of Z) { cuts.push(Math.max(0, Math.min(total, z.s0)), Math.max(0, Math.min(total, z.s1))); }
    cuts.sort((a, b) => a - b);
    const uniq = [];
    for (const c of cuts) if (!uniq.length || c - uniq[uniq.length - 1] > 1e-9) uniq.push(c);
    const segs = [];
    for (let i = 1; i < uniq.length; i++) {
      const s0 = uniq[i - 1], s1 = uniq[i], mid = (s0 + s1) / 2;
      let pick = null;
      for (const z of Z) {
        if (mid < z.s0 - 1e-9 || mid > z.s1 + 1e-9) continue;
        if (!pick || extentOf(z) < extentOf(pick) - 1e-12) pick = z;
      }
      const width = pick ? pick.width : base.width, gap = pick ? pick.gap : base.gap;
      const prev = segs[segs.length - 1];
      if (prev && Math.abs(prev.width - width) <= 1e-9 && Math.abs(prev.gap - gap) <= 1e-9) prev.s1 = s1;
      else segs.push({s0, s1, width, gap, left:null, right:null});
    }
    // At every boundary between adjacent segments, place the ramp on the wider side so
    // copper never exceeds what was routed (and checked) there; abutting zones ramp directly.
    for (let i = 0; i + 1 < segs.length; i++) {
      const A = segs[i], B = segs[i + 1], L = rampLen(A, B, style);
      if (extentOf(A) >= extentOf(B) - 1e-12) A.right = {L, toW:B.width, toG:B.gap};
      else B.left = {L, fromW:A.width, fromG:A.gap};
    }
    // Clamp ramps within their own segment so opposing ramps never overlap.
    const ramps = [];
    for (const seg of segs) {
      const segLen = seg.s1 - seg.s0;
      const lL = seg.left ? seg.left.L : 0, rL = seg.right ? seg.right.L : 0;
      let scale = 1;
      if (lL + rL > segLen && lL + rL > 0) scale = segLen / (lL + rL);
      if (seg.left) {
        seg.left.L = Math.max(1e-9, lL * scale);
        seg.left.r0 = seg.s0; seg.left.r1 = seg.s0 + seg.left.L;
        ramps.push({r0:seg.left.r0, r1:seg.left.r1, dw:Math.abs(seg.width - seg.left.fromW)});
      }
      if (seg.right) {
        seg.right.L = Math.max(1e-9, rL * scale);
        seg.right.r0 = seg.s1 - seg.right.L; seg.right.r1 = seg.s1;
        ramps.push({r0:seg.right.r0, r1:seg.right.r1, dw:Math.abs(seg.right.toW - seg.width)});
      }
    }
    const sizeAt = s => {
      let seg = segs[segs.length - 1];
      for (let i = 0; i < segs.length; i++) if (s <= segs[i].s1 + 1e-12) { seg = segs[i]; break; }
      if (seg.left && s < seg.left.r1 - 1e-12) {
        const t = Math.max(0, Math.min(1, (s - seg.left.r0) / seg.left.L)), g = ease(t, style);
        return [seg.left.fromW + (seg.width - seg.left.fromW) * g, seg.left.fromG + (seg.gap - seg.left.fromG) * g];
      }
      if (seg.right && s > seg.right.r0 + 1e-12) {
        const t = Math.max(0, Math.min(1, (s - seg.right.r0) / seg.right.L)), g = ease(t, style);
        return [seg.width + (seg.right.toW - seg.width) * g, seg.gap + (seg.right.toG - seg.gap) * g];
      }
      return [seg.width, seg.gap];
    };
    const at = new Set(cum.map(x => +x.toFixed(9)));
    const marks = [...cum];
    for (const r of ramps) {
      const n = style === "step" ? 1 : style === "rounded" ? Math.max(4, steps) : r.dw > 1e-9 ? Math.max(1, steps) : 1;
      for (let k = 0; k <= n; k++) marks.push(r.r0 + (r.r1 - r.r0) * k / n);
    }
    const list = marks.filter(s => s > 1e-9 && s < total - 1e-9 || at.has(+s.toFixed(9))).sort((a, b) => a - b);
    const S = [];
    for (const s of list) if (!S.length || s - S[S.length - 1] > 1e-7) S.push(s);
    const pts = [], d = [], w = [];
    for (const s of S) {
      const p = pointAt(centre, cum, s);
      if (pts.length && dist(p, pts[pts.length - 1]) <= 1e-12) continue;
      const [ww, gg] = sizeAt(s);
      pts.push(p); w.push(ww); d.push((gg + ww) / 2);
    }
    return {pts, d, w, zones:Z};
  }
  // Mitred parallel offset with a per-vertex signed distance (positive = left of travel).
  const offsetVar = (pts, ds) => C.offsetPolyline(pts, ds);
  const qw = w => Math.round(w * 1e6) / 1e6;
  // Splits a polyline with per-segment widths into constant-width track pieces.
  function piecesOf(pts, segW) {
    const out = [];
    let run = [pts[0]], w = segW[0];
    for (let i = 1; i < pts.length; i++) {
      if (Math.abs(segW[i - 1] - w) > 1e-9 && run.length > 1) { out.push({points:simplify(run), width:w}); run = [pts[i - 1]]; }
      w = segW[i - 1]; run.push(pts[i]);
    }
    if (run.length > 1) out.push({points:simplify(run), width:w});
    return out;
  }
  // Exact minimum edge-to-edge distance between two sets of pieces (axis-swept when large).
  function minGap(A, B) {
    const group = list => {
      const map = new Map(); let ord = 0;
      for (const p of list) {
        const P = p.points, hw = p.width / 2, out = map.get(p.layer) || map.set(p.layer, []).get(p.layer);
        for (let i = 1; i < P.length; i++) { const a = P[i - 1], b = P[i]; out.push({a, b, hw, x0:Math.min(a[0], b[0]), x1:Math.max(a[0], b[0]), y0:Math.min(a[1], b[1]), y1:Math.max(a[1], b[1]), ord:ord++}); }
      }
      return map;
    };
    const byA = group(A), byB = group(B);
    let bestM = Infinity, bestA = Infinity, bestB = Infinity, bestAt = null;
    const check = (u, v) => {
      const h = u.hw + v.hw, lim = bestM + h;
      if (v.x0 > u.x1 + lim || v.x1 < u.x0 - lim || v.y0 > u.y1 + lim || v.y1 < u.y0 - lim) return;
      const g = segmentDistance(u.a, u.b, v.a, v.b) - h;
      if (g < bestM || (g === bestM && (u.ord < bestA || (u.ord === bestA && v.ord < bestB)))) { bestM = g; bestA = u.ord; bestB = v.ord; bestAt = u.b; }
    };
    const bs = (arr, n, pred) => { let l = 0, r = n; while (l < r) { const mid = (l + r) >>> 1; if (pred(arr[mid])) l = mid + 1; else r = mid; } return l; };
    for (const [layer, segsA] of byA) {
      const segsB = byB.get(layer); if (!segsB?.length) continue;
      if (segsA.length * segsB.length <= 64) { for (const u of segsA) for (const v of segsB) check(u, v); continue; }
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, maxHwB = 0;
      for (const v of segsB) { if (v.x0 < x0) x0 = v.x0; if (v.x1 > x1) x1 = v.x1; if (v.y0 < y0) y0 = v.y0; if (v.y1 > y1) y1 = v.y1; if (v.hw > maxHwB) maxHwB = v.hw; }
      const useX = (x1 - x0) >= (y1 - y0), nB = segsB.length;
      const sorted = segsB.slice().sort((u, v) => (useX ? u.x0 - v.x0 : u.y0 - v.y0) || u.ord - v.ord);
      const loArr = new Float64Array(nB), prefHi = new Float64Array(nB);
      for (let j = 0, runHi = -Infinity; j < nB; j++) { const s = sorted[j]; loArr[j] = useX ? s.x0 : s.y0; prefHi[j] = runHi = Math.max(runHi, useX ? s.x1 : s.y1); }
      for (const u of segsA) { const l = bs(loArr, nB, x => x < (useX ? u.x0 : u.y0)); if (l > 0) check(u, sorted[l - 1]); if (l < nB) check(u, sorted[l]); if (l + 1 < nB) check(u, sorted[l + 1]); }
      for (const u of segsA) {
        const uLo = useX ? u.x0 : u.y0, uHi = useX ? u.x1 : u.y1, lim = bestM + u.hw + maxHwB;
        const lo = Number.isFinite(lim) ? bs(prefHi, nB, x => x < uLo - lim) : 0, hi = Number.isFinite(lim) ? bs(loArr, nB, x => x <= uHi + lim) : nB;
        for (let j = lo; j < hi; j++) check(u, sorted[j]);
      }
    }
    return {gap:bestM, at:bestAt};
  }

  // ------------------------------------------------------------ session
  function begin(board, defs, o = {}) {
    const pair = o.pair || (o.netP && o.netN ? {name:o.pairName || o.netP, positive:o.netP, negative:o.netN} : find(board, o.net, o));
    if (!pair) throw Error("Choose a net that belongs to a differential pair.");
    const W = C.worldFor(board, defs, o), rules = C.rulesFor(board, o.rules, o.project, defs);
    W.scene.reset();
    const len = (mm, digits) => Waffle.units.readout(mm, o.unit, digits), num = mm => Waffle.units.reading(mm, o.unit);
    const P = pair.positive, N = pair.negative;
    const idP = W.netIds.has(P) ? W.netIds.get(P) : 1e9, idN = W.netIds.has(N) ? W.netIds.get(N) : 1e9 + 1;
    let layer = o.layer || "Top";
    if (C.layerIndex(layer) < 0) throw Error("Choose a copper layer to route on.");
    if (rules.allowsLayer && (!rules.allowsLayer(P, layer) || !rules.allowsLayer(N, layer)))
      throw Error("Layer " + layer + " is not allowed for routing.");
    const dp = rules.diffPair(P, N, pair.name, layer);
    const st = {
      mode:C.MODES.includes(o.mode) ? o.mode : "walkaround",
      corner:C.CORNERS.includes(o.corner) ? o.corner : "45", bend:!!o.bend, bendLockedAt:null, pushVias:o.pushVias !== false,
      widthOverride:finite(o.width), gapOverride:finite(o.gap),
      minWidthOverride:finite(o.minWidth), minGapOverride:finite(o.minGap), maxUncoupledOverride:finite(o.maxUncoupled),
      width:finite(o.width) ? o.width : dp.width, gap:finite(o.gap) ? o.gap : dp.gap,
      via:o.viaStyle && finite(o.viaStyle.diameter) ? {...o.viaStyle} : (() => { const v = rules.via([P,N]); return {diameter:v.diameter, drill:v.drill}; })(),
      arcRadius:finite(o.arcRadius) ? o.arcRadius : null, maxUncoupled:finite(o.maxUncoupled) ? o.maxUncoupled : dp.maxUncoupled,
      autoShrink:o.autoShrink !== false, transition:TRANSITIONS.includes(o.transition) ? o.transition : "mitered", taperSteps:finite(o.taperSteps) ? Math.max(1, Math.min(8, o.taperSteps | 0)) : 3,
      minWidth:finite(o.minWidth) ? o.minWidth : dp.minWidth, minGap:finite(o.minGap) ? o.minGap : dp.minGap,
      legs:[], vias:[], undo:[], base:new Map(), last:null, cursor:null, moveMs:o.moveBudgetMs || 4, pushMs:o.pushBudgetMs || 5,
      interactive:!!o.interactive
    };
    st.width0 = st.width;
    const clrPN = l => rules.clearance(P, N, l);
    function applyLayerRules(lay) {
      const dpl = rules.diffPair(P, N, pair.name, lay);
      if (!st.widthOverride) { st.width = dpl.width; st.width0 = st.width; }
      if (!st.gapOverride) st.gap = dpl.gap;
      if (!st.minWidthOverride) st.minWidth = dpl.minWidth;
      if (!st.minGapOverride) st.minGap = dpl.minGap;
      if (!st.maxUncoupledOverride) st.maxUncoupled = dpl.maxUncoupled;
    }
    // Start terminals: explicit, or the nearest P and N pads, vias, or open track endpoints around `start`.
    let sP = o.startP, sN = o.startN;
    if (!sP || !sN) {
      const t = terminals(W, o.start, idP, idN, C.layerIndex(layer));
      if (!t.P || !t.N) throw Error("Start on a pad of " + P + " or " + N + " with its partner nearby.");
      sP = t.P.at; sN = t.N.at; st.startOwners = new Set([t.P.owner, t.N.owner]);
    }
    const denied = C.denial(W, rules, P, layer, sP) || C.denial(W, rules, N, layer, sN);
    if (denied) throw Error(denied);
    const newLeg = (lay, a, b) => ({layer:lay, sP:[a[0], a[1]], sN:[b[0], b[1]], centre:null, dir:null, side:0, width:st.width, gap:st.gap, zones:[], manualEnd:0});
    st.legs.push(newLeg(layer, sP, sN));
    let ctx = null;
    const leg = () => st.legs[st.legs.length - 1];
    const half = () => (st.gap + st.width) / 2;
    const shrinkLimits = () => ({w:Math.min(st.width, finite(st.minWidth) ? st.minWidth : st.width), g:Math.min(st.gap, finite(st.minGap) ? st.minGap : st.gap)});
    const ctxCache = new Map(), netCtxCache = new Map();
    // The pair as one ribbon: each trace's centre line is half a pitch from the pair's; pad widens the ribbon.
    function contextFor(lay, gap, width, pad = 0) {
      const hw = gap / 2 + width + pad, lane = (gap + width) / 2;
      const base = C.baseCorner(st.corner), k = lay + "|" + hw.toFixed(9) + "|" + lane.toFixed(9) + "|" + base;
      let c = ctxCache.get(k);
      if (!c || c.epoch !== W.hullEpoch) {
        c = C.makeContext(W, rules, {layer:lay, hw, lane, net:idP, net2:idN, netName:P, net2Name:N, base, dirs:{"45":8, "90":4, any:16}[base]});
        c.epoch = W.hullEpoch;
        if (ctxCache.size > 24) ctxCache.clear();
        ctxCache.set(k, c);
      }
      c.exempt = new Set(); c.endExempt.clear();
      return c;
    }
    function netContextFor(lay, width, net) {
      const k = lay + "|" + width.toFixed(9) + "|" + net;
      let c = netCtxCache.get(k);
      if (!c || c.epoch !== W.hullEpoch) {
        const id = net === P ? idP : idN;
        c = C.makeContext(W, rules, {layer:lay, hw:width / 2, net:id, netName:net, base:"any", dirs:8, ignoreTransient:true});
        c.epoch = W.hullEpoch;
        if (netCtxCache.size > 32) netCtxCache.clear();
        netCtxCache.set(k, c);
      }
      c.exempt.clear(); c.endExempt.clear();
      return c;
    }
    function context() { const l = leg(); ctx = contextFor(l.layer, st.gap, st.width); return ctx; }
    function saveState() {
      return {
        legs:st.legs.map(l => ({...l, sP:[l.sP[0], l.sP[1]], sN:[l.sN[0], l.sN[1]], centre:l.centre ? l.centre.slice() : null, zones:(l.zones || []).slice()})),
        vias:st.vias.length, undo:st.undo.length, base:new Map(st.base), bendLockedAt:st.bendLockedAt,
        width:st.width, width0:st.width0, gap:st.gap, minWidth:st.minWidth, minGap:st.minGap, maxUncoupled:st.maxUncoupled
      };
    }
    function restoreState(s) {
      st.legs = s.legs; st.vias.length = s.vias; st.undo.length = s.undo; st.base = s.base; st.bendLockedAt = s.bendLockedAt;
      st.width = s.width; st.width0 = s.width0; st.gap = s.gap; st.minWidth = s.minWidth; st.minGap = s.minGap; st.maxUncoupled = s.maxUncoupled;
      st.last = null; ctx = null;
      restoreScene();
      if (st.cursor) st.last = evaluate(st.cursor).r;
    }
    // Breakout: where the coupled section starts for a first direction u.
    function breakout(l, u) {
      const m = [(l.sP[0] + l.sN[0]) / 2, (l.sP[1] + l.sN[1]) / 2], n = [-u[1], u[0]], d = half();
      const lat = (l.sP[0] - m[0]) * n[0] + (l.sP[1] - m[1]) * n[1], along = (l.sP[0] - m[0]) * u[0] + (l.sP[1] - m[1]) * u[1];
      const side = lat >= 0 ? 1 : -1;
      const change = Math.abs(side * d - lat), b = Math.max(0, Math.abs(along) + change);
      const c0 = [m[0] + u[0] * b, m[1] + u[1] * b];
      return {m, c0, side, n, b};
    }
    // Pad-to-coupled-start connection whose last leg runs along u where possible.
    function fan(pad, q, u, base) {
      if (dist(pad, q) < 1e-9) return [pad, q];
      for (const bend of [false, true]) {
        const c = connector(pad, q, base, bend), a = c[c.length - 2];
        const vx = q[0] - a[0], vy = q[1] - a[1], l = Math.hypot(vx, vy);
        if (l > 1e-9 && Math.abs(vx / l * u[1] - vy / l * u[0]) < 1e-6 && vx * u[0] + vy * u[1] > 0) return c;
      }
      return connector(pad, q, base, false);
    }
    // The anchored pair (except the section the head continues from) and earlier vias
    // are obstacles for the head: a pair may not cross or crowd its own earlier copper.
    function selfObstacles() {
      const sc = W.scene;
      for (let i = 0; i < st.legs.length; i++) {
        const l = st.legs[i];
        if (l.bridge) {
          const li = C.layerIndex(l.layer);
          for (const q of l.piecesP) sc.addLine(q.points, q.width / 2, li, li, -2);
          for (const q of l.piecesN) sc.addLine(q.points, q.width / 2, li, li, -2);
          continue;
        }
        if (!l.centre || l.centre.length < 2) continue;
        const li = C.layerIndex(l.layer), last = i === st.legs.length - 1;
        const pts = last ? l.centre.slice(0, -1) : l.centre;
        if (pts.length < 2) continue;
        const r = (l.gap / 2 + l.width) + clrPN(l.layer);
        if (last) {
          // Keep clear of the segment joint, where the head legitimately starts.
          const a = pts[pts.length - 2], b = pts[pts.length - 1], L = dist(a, b), cut = Math.min(L, 2 * r + (st.gap / 2 + st.width));
          if (L - cut > 1e-6) sc.addLine([...pts.slice(0, -1), [b[0] + (a[0] - b[0]) * cut / L, b[1] + (a[1] - b[1]) * cut / L]], r - 1e-6, li, li, -2);
          else if (pts.length > 2) sc.addLine(pts.slice(0, -1), r - 1e-6, li, li, -2);
        } else sc.addLine(pts, r - 1e-6, li, li, -2);
      }
      const curL = leg(), curLi = C.layerIndex(curL.layer);
      for (const v of st.vias) {
        for (const pt of C.viaParts(v)) {
          const vp = finite(pt.x) && finite(pt.y) ? [pt.x, pt.y] : [v.x, v.y];
          const isCurStart = dist(vp, curL.sP) < 1e-6 || dist(vp, curL.sN) < 1e-6;
          const clr = Math.max(clrPN(C.layerName(pt.lo)), clrPN(C.layerName(pt.hi)), pt.lo <= curLi && curLi <= pt.hi ? clrPN(curL.layer) : 0);
          const r = pt.diameter / 2 + clr;
          if (isCurStart && pt.lo <= curLi && curLi <= pt.hi && (!curL.centre || curL.centre.length < 2 || dist(curL.centre[curL.centre.length - 1], vp) <= r + (st.gap / 2 + st.width) + 0.05)) continue;
          sc.addLine([vp], r - 1e-6, pt.lo, pt.hi, -2);
        }
      }
    }
    function restoreScene() { const sc = W.scene; sc.reset(); for (const [k, g] of st.base) sc.set(k, g); selfObstacles(); }
    // Side hysteresis (as the single-track router): from the same start the centreline keeps going
    // round obstacles the way it went last time unless the other way is clearly shorter.
    const slack = finite(o.sideSlack) ? Math.max(0, o.sideSlack) : 1;
    const sticky = (c, a) => slack && st.side && st.sideAt && st.sideHw === c.hw && dist(st.sideAt, a) < 1e-9 ? {side:st.side, slack:slack * (2 * c.hw + c.clr[0]) * 0.5} : {};  // clr[0]: the no-net clearance
    const walkSticky = (c, a, p, lockBend) => {
      if (C.clock() > c.until) { const t = C.truncate(c, connector(a, p, C.baseCorner(st.corner), st.bend), true); return {path:t.path, ok:false, status:"blocked", side:0}; }
      const r = C.walkaround(c, a, p, st.bend, {...sticky(c, a), lockBend, clamp:true, tryAlt:!lockBend});
      if (r.ok && r.side) { st.side = r.side; st.sideAt = [a[0], a[1]]; st.sideHw = c.hw; }
      return r;
    };
    // Maximum outer-bend miter protrusion past hw for a centreline with offset distance d.
    function maxMiterProtrusion(pts, d) {
      let m = 0;
      for (let i = 1; i < pts.length - 1; i++) {
        const a = pts[i - 1], b = pts[i], c = pts[i + 1];
        const l1 = dist(a, b), l2 = dist(b, c);
        if (l1 < 1e-9 || l2 < 1e-9) continue;
        const n1x = -(b[1] - a[1]) / l1, n1y = (b[0] - a[0]) / l1;
        const n2x = -(c[1] - b[1]) / l2, n2y = (c[0] - b[0]) / l2;
        const mx = n1x + n2x, my = n1y + n2y, ml = Math.hypot(mx, my);
        if (ml < 1e-9) continue;
        const cs = Math.max(0.2, (mx * n1x + my * n1y) / ml);
        const p = d * (1 / cs - 1);
        if (p > m) m = p;
      }
      return m;
    }
    // Routes the centreline from `a` to `p` in the current mode (with optional start-breakout `stub`).
    function centreRoute(c, a, p, stub = null, stubBlocked = false) {
      const base = C.baseCorner(st.corner), direct = connector(a, p, base, st.bend);
      const fullDirect = stub ? simplify([stub, ...direct]) : direct;
      let path = fullDirect, status = "ok", pushed = false, usedStub = !!stub;
      const lockBend = st.bendLockedAt === "__start__" ? !leg().centre : !!(st.bendLockedAt && dist(st.bendLockedAt, a) < 1e-9);
      const altClear = () => {
        if (base === "any" || lockBend) return null;
        const alt = connector(stubBlocked ? stub : a, p, base, !st.bend);
        const fullAlt = !stubBlocked && stub ? simplify([stub, ...alt]) : alt;
        return C.pathHit(c, fullAlt, true) ? null : fullAlt;
      };
      const tryPush = () => {
        const li = c.li, heads = [{pts:fullDirect, hw:c.hw, lane:c.lane, net:idP, net2:idN, lo:li, hi:li}];
        for (const l of st.legs) if (l.centre && l.centre.length > 1 && C.layerIndex(l.layer) === li) heads.push({pts:l.centre, hw:l.gap / 2 + l.width, lane:(l.gap + l.width) / 2, net:idP, net2:idN, lo:li, hi:li});
        const r = C.shove(null, c, heads, {ms:st.pushMs, shoves:48, pushVias:st.pushVias});
        if (r.ok) return r;
        restoreScene();
        return null;
      };
      const directHit = stubBlocked || C.pathHit(c, fullDirect, true);
      if (st.mode === "ignore") { if (directHit) status = "violation"; usedStub = false; }
      else if (st.mode === "stop") {
        const t = C.truncate(c, stubBlocked ? connector(stub, p, base, st.bend) : fullDirect, true);
        path = t.path; status = t.clipped ? "blocked" : "ok"; usedStub = false;
      } else if (st.mode === "push") {
        if (directHit) {
          const alt = altClear();
          if (alt) { path = alt; usedStub = false; }
          else if (tryPush()) { pushed = true; status = "pushed"; usedStub = false; }
          else { const r = walkSticky(c, stubBlocked ? stub : a, p, lockBend); path = r.path; status = r.status; if (stubBlocked) usedStub = false; }
        } else usedStub = false;
      } else if (st.mode === "hug") {
        if (directHit) {
          const alt = altClear();
          if (alt) { path = alt; usedStub = false; }
          else {
            const r = walkSticky(c, stubBlocked ? stub : a, p, lockBend); path = r.path; status = r.status; if (stubBlocked) usedStub = false;
            const wPath = usedStub && stub ? simplify([stub, ...r.path]) : r.path;
            const grazing = !r.ok && r.clamped && r.blocked >= 0 && !C.crossesCopper(W, r.blocked, fullDirect, c.hw);  // see router.js
            const directLen = pathLength(fullDirect), walkLen = pathLength(wPath);
            const bigDetour = r.ok && walkLen > Math.max(directLen + 2.0, 1.8 * directLen);
            if (!grazing && (!r.ok || bigDetour)) {
              const sh = tryPush();
              if (sh) {
                if (r.ok && (sh.addedLen + sh.movedVias * 2.0) > (walkLen - directLen)) restoreScene();
                else { path = fullDirect; pushed = true; status = "pushed"; usedStub = false; }
              }
            }
          }
        } else usedStub = false;
      } else {
        if (directHit) {
          const alt = altClear();
          if (alt) { path = alt; usedStub = false; }
          else { const r = walkSticky(c, stubBlocked ? stub : a, p, lockBend); path = r.path; status = r.status; if (stubBlocked) usedStub = false; }
        } else usedStub = false;
      }
      if (usedStub && stub) path = simplify([stub, ...path]);
      if (C.hasArc(st.corner) && path.length > 2) {
        const R = Math.max(st.arcRadius || 0, half() + st.width / 2 + 0.05, 2.5 * st.width);
        path = fillet(path, R, st.mode === "ignore" ? null : pts => C.pathClear(c, pts));
      }
      return {path, status, pushed};
    }
    // The pair leaves (or arrives at) two terminals perpendicular to their axis,
    // on the side facing `toward`, so both fans are symmetric.
    function exitDir(a, b, toward, base) {
      const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], ax = b[0] - a[0], ay = b[1] - a[1], l = Math.hypot(ax, ay);
      const v = [toward[0] - m[0], toward[1] - m[1]];
      if (l < 1e-9) return Math.hypot(v[0], v[1]) > 1e-9 ? C.snapDirection(v[0], v[1], base) : [1, 0];
      let n = [-ay / l, ax / l];
      if (v[0] * n[0] + v[1] * n[1] < 0) n = [-n[0], -n[1]];
      return C.snapDirection(n[0], n[1], base === "90" ? "90" : "45");
    }
    // Arc-length intervals of `path` where copper of half width cf.hw does not fit.
    function constrictions(cf, path) {
      const out = []; let s = 0;
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1], b = path[i], L = dist(a, b);
        if (L > 1e-12 && C.segmentHit(cf, a[0], a[1], b[0], b[1], true) >= 0) {
          const at = t => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
          let lo = 0, hi = 1;
          for (let k = 0; k < 14; k++) { const m = (lo + hi) / 2, q = at(m); if (C.segmentHit(cf, a[0], a[1], q[0], q[1], true) >= 0) hi = m; else lo = m; }
          const tIn = lo; lo = 0; hi = 1;
          for (let k = 0; k < 14; k++) { const m = (lo + hi) / 2, q = at(m); if (C.segmentHit(cf, q[0], q[1], b[0], b[1], true) >= 0) lo = m; else hi = m; }
          out.push([s + tIn * L, s + hi * L]);
        }
        s += L;
      }
      const merged = [];
      for (const iv of out) { const m = merged[merged.length - 1]; if (m && iv[0] - m[1] < 0.1) m[1] = Math.max(m[1], iv[1]); else merged.push([...iv]); }
      return merged;
    }
    // Auto-shrink: when the pair at full size is blocked or forced into a long detour,
    // route at the rule minimums and neck down only where (and only as much as) needed.
    function shrinkRoute(c, a, target, stub, full, li, force = false) {
      const lim = shrinkLimits();
      if (lim.w >= st.width - 1e-9 && lim.g >= st.gap - 1e-9) return null;
      const lead = stub ? dist(stub, a) : 0, direct = dist(a, target) + lead;
      const fullEnd = full.path[full.path.length - 1], fullReach = !force && dist(fullEnd, target) < 1e-6 && (full.status === "ok" || full.status === "pushed");
      const fullLen = pathLength(full.path);
      if (fullReach && fullLen <= 1.15 * direct + 0.3) return null;
      const deadline = force ? st.w0 + st.moveMs : st.w0 + st.moveMs * 0.85;
      if (C.clock() > deadline) return null;
      const fullMods = new Map(W.scene.mods);
      restoreScene();
      const cn = contextFor(leg().layer, lim.g, lim.w);
      cn.until = deadline;
      const sb = !!stub && C.segmentHit(cn, stub[0], stub[1], a[0], a[1], true) >= 0;
      const rn = centreRoute(cn, sb ? stub : a, target, sb ? null : stub, false);
      const nEnd = rn.path[rn.path.length - 1], nReach = dist(nEnd, target) < 1e-6 && (rn.status === "ok" || rn.status === "pushed"), nLen = pathLength(rn.path);
      const better = nReach ? (!fullReach || nLen < fullLen - Math.max(0.3, 0.1 * fullLen)) : !fullReach && dist(nEnd, target) < dist(fullEnd, target) - 0.05;
      if (!better) { restoreScene(); for (const [k, g] of fullMods) W.scene.set(k, g); return null; }
      const full2 = contextFor(leg().layer, st.gap, st.width);
      const zones = [];
      for (const [s0, s1] of constrictions(full2, rn.path)) {
        // Smallest shrink factor that clears this interval.
        const part = slice(rn.path, Math.max(0, s0 - 1e-4), s1 + 1e-4);
        const fits = lam => {
          const w = st.width - (st.width - lim.w) * lam, g = st.gap - (st.gap - lim.g) * lam, cc = contextFor(leg().layer, g, w);
          for (let i = 1; i < part.length; i++) if (C.segmentHit(cc, part[i - 1][0], part[i - 1][1], part[i][0], part[i][1], true) >= 0) return false;
          return true;
        };
        let lo = 0, hi = 1;
        if (C.clock() < st.w0 + st.moveMs && fits(1)) for (let k = 0; k < 5 && C.clock() < st.w0 + st.moveMs; k++) { const m = (lo + hi) / 2; if (fits(m)) hi = m; else lo = m; }
        const w = Math.max(lim.w, Math.floor((st.width - (st.width - lim.w) * hi) * 1e4) / 1e4), g = Math.max(lim.g, Math.floor((st.gap - (st.gap - lim.g) * hi) * 1e4) / 1e4);
        zones.push({s0, s1, width:w, gap:g, kind:"shrink"});
      }
      void li;
      return {r:rn, zones};
    }
    // Uncoupled length already accumulated before the current end breakout (earlier legs + current start fan).
    function priorUncoupled(br, u) {
      const base = C.baseCorner(st.corner), l = leg(), t0 = traces(null);
      let p = t0.unP, n = t0.unN;
      if (!l.centre && br) {
        const h = half();
        const oP = [br.c0[0] + br.n[0] * h * br.side, br.c0[1] + br.n[1] * h * br.side];
        const oN = [br.c0[0] - br.n[0] * h * br.side, br.c0[1] - br.n[1] * h * br.side];
        p += pathLength(fan(l.sP, oP, u, base));
        n += pathLength(fan(l.sN, oN, u, base));
      }
      return Math.max(p, n);
    }
    // Pad entry (fine-pitch QFN/QFP pins whose neighbours crowd the pair): the coupled section
    // ends where the pair still fits, straight out from the pads, and each net finishes with a
    // short uncoupled fan to its pad, within the rule's max uncoupled length (neck-down to the
    // rule minimum width when the full width does not clear).
    function padEntry(c, a, stub, eb, sd, priorUn = 0, existingR = null) {
      const out = eb.out, pitch = st.gap + st.width, b0 = dist(eb.m, eb.c0), h = half(), n = [-out[1], out[0]];
      const cap = finite(st.maxUncoupled) && st.maxUncoupled > 0 ? Math.max(0, st.maxUncoupled - priorUn) : Math.max(2.5, 6 * pitch);
      if (cap <= 1e-9) return null;
      const lay = leg().layer, curDp = rules.diffPair(P, N, pair.name, lay);
      const neckCap = finite(curDp.neck) && curDp.neck >= 0 ? curDp.neck : Infinity;
      const step = Math.max(0.05, pitch / 4), base = C.baseCorner(st.corner), stop = C.clock() + 2 * st.moveMs + 8;
      const widths = [st.width, ...(finite(st.minWidth) && st.minWidth < st.width - 1e-9 ? [st.minWidth] : [])];
      let routes = 0;
      const sb = !!stub && C.segmentHit(c, stub[0], stub[1], a[0], a[1], true) >= 0;
      const startD = existingR ? b0 : b0 + step;
      for (let d = startD; d - b0 <= cap + 1e-9 && routes < 6 && C.clock() < stop; d += step) {
        const q = [eb.m[0] + out[0] * d, eb.m[1] + out[1] * d], qa = [q[0] + out[0] * pitch, q[1] + out[1] * pitch];
        const atB0 = existingR && Math.abs(d - b0) < 1e-9;
        if (!atB0 && C.segmentHit(c, qa[0], qa[1], q[0], q[1], true) >= 0) continue;
        // The pair arrives along -out: P runs on the left of travel for side +1.
        const oP = [q[0] - n[0] * h * sd, q[1] - n[1] * h * sd], oN = [q[0] + n[0] * h * sd, q[1] + n[1] * h * sd];
        const fP = fan(eb.P, oP, out, base), fN = fan(eb.N, oN, out, base);
        const fLen = Math.max(pathLength(fP), pathLength(fN));
        if (fLen > cap + 1e-9) break;
        const w = widths.find(x => (x >= st.width - 1e-9 || fLen <= neckCap + 1e-9) && fanClear(fP, P, x, lay) && fanClear(fN, N, x, lay));
        if (w == null) continue;
        if (atB0) return {r:existingR, target:q, endBreak:{...eb, c0:q, entry:true, fanWidth:w < st.width - 1e-9 ? w : null}};
        routes++;
        c.until = C.clock() + st.moveMs; restoreScene();
        const r = centreRoute(c, sb ? stub : a, qa, sb ? null : stub, false);
        if (r.status === "blocked" || dist(r.path[r.path.length - 1], qa) > 1e-6) continue;
        r.path = simplify([...r.path, q]);
        return {r, target:q, endBreak:{...eb, c0:q, entry:true, fanWidth:w < st.width - 1e-9 ? w : null}};
      }
      return null;
    }
    function compute(p) {
      return C.realtime(() => computeHead(p), {span:globalThis.WaffleDiagnostics?.performance?.begin("routing", "compute"), ms:st.interactive ? undefined : Infinity});
    }
    function computeHead(p) {
      const t0 = now(), w0 = C.clock(), l = leg(), base = C.baseCorner(st.corner), c = context(), lim = shrinkLimits();
      // With auto-shrink available, the full-size attempt gets part of the move budget.
      const canShrink = st.autoShrink && st.mode !== "ignore" && (lim.w < st.width - 1e-9 || lim.g < st.gap - 1e-9);
      c.until = w0 + st.moveMs * (canShrink ? 0.5 : 1); restoreScene(); st.w0 = w0;
      // End terminals: the cursor on a pad, via, or open track endpoint of either net (other than start).
      const li = C.layerIndex(l.layer);
      const atEnd = (() => {
        const hit = C.sameNetAt(W, idP, li, p, st.startOwners) || C.sameNetAt(W, idN, li, p, st.startOwners);
        if (!hit) return null;
        if (hit.kind !== "pad" && hit.kind !== "via") {
          if (hit.kind !== "track") return null;
          const rec = W.owners[hit.owner], pts = rec?.item?.points;
          if (!Array.isArray(pts) || pts.length < 2) return null;
          const tol = Math.max(rec.item.width || 0.2, 0.25);
          const nearOpen = [pts[0], pts[pts.length - 1]].some(e => dist(e, p) <= tol && isOpenEndpoint(W, e, li, rec.net, hit.owner));
          if (!nearOpen) return null;
        }
        const t = terminals(W, p, idP, idN, li, 6, st.startOwners);
        return t.P && t.N ? t : null;
      })();
      const u = l.dir || exitDir(l.sP, l.sN, p, base);
      const br = l.centre ? null : breakout(l, u);
      // Run straight on past the terminals before the coupled section may turn,
      // so neither trace swings back beside its partner's pad.
      let a = l.centre ? l.centre[l.centre.length - 1] : br.c0, stub = null, stubBlocked = false;
      if (!l.centre) {
        const ext = Math.max(extent(l.sP, li), extent(l.sN, li));
        const len = Math.max(0, ext + clrPN(l.layer) + half() + st.width / 2 - br.b);
        if (len > 1e-9) {
          stub = br.c0; a = [br.c0[0] + u[0] * len, br.c0[1] + u[1] * len];
          if (C.segmentHit(c, stub[0], stub[1], a[0], a[1], true) >= 0) {
            if (st.mode === "walkaround" || st.mode === "stop") { a = br.c0; stub = null; }
            else stubBlocked = true;
          }
        }
      }
      let target = p, endBreak = null;
      if (atEnd) {
        // The coupled section ends before the end pads; fans run from there.
        const out = exitDir(atEnd.P.at, atEnd.N.at, a, base);
        const eb = breakout({sP:atEnd.P.at, sN:atEnd.N.at}, out);
        target = eb.c0; endBreak = {P:atEnd.P.at, N:atEnd.N.at, m:eb.m, c0:eb.c0, out};
        // P runs on the left of travel for side +1; arriving along -out, its pad must be on that side.
        const latP = (atEnd.P.at[0] - eb.m[0]) * out[1] - (atEnd.P.at[1] - eb.m[1]) * out[0];
        if (Math.abs(latP) > 1e-9 && Math.sign(latP) !== (l.centre ? l.side : br.side)) {
          endBreak.twisted = true;
          const oP = W.owners[atEnd.P.owner], oN = W.owners[atEnd.N.owner];
          if (oP?.parent && oP.parent === oN?.parent && oP.item?.number != null && oN.item?.number != null) endBreak.swap = {partId:oP.parent.id, ref:oP.parent.ref, pins:[String(oP.item.number), String(oN.item.number)]};
        }
      }
      if (dist(a, target) < 1e-9 && !endBreak) return {empty:true, status:"ok", ms:now() - t0};
      let r = centreRoute(c, a, target, stub, stubBlocked);
      let zones = [];
      if (st.autoShrink && st.mode !== "ignore") {
        const s = shrinkRoute(c, a, target, stub, r, li);
        if (s) { r = s.r; zones = s.zones; }
      }
      if (endBreak && st.mode !== "ignore") {
        const sd = l.centre ? l.side : br.side;
        const reachedTarget = r.status !== "blocked" && dist(r.path[r.path.length - 1], target) < 1e-6;
        let endFansBad = false;
        if (reachedTarget) {
          const h = half(), en = [-endBreak.out[1], endBreak.out[0]];
          const oP = [target[0] - en[0] * h * sd, target[1] - en[1] * h * sd], oN = [target[0] + en[0] * h * sd, target[1] + en[1] * h * sd];
          let fP = fan(endBreak.P, oP, endBreak.out, base).reverse(), fN = fan(endBreak.N, oN, endBreak.out, base).reverse();
          if (st.transition === "rounded") {
            fP = fillet(fP, 2 * st.width, pts => fanClear(pts, P, st.width, l.layer));
            fN = fillet(fN, 2 * st.width, pts => fanClear(pts, N, st.width, l.layer));
          }
          endFansBad = !fanClear(fP, P, st.width, l.layer) || !fanClear(fN, N, st.width, l.layer);
        }
        if (!reachedTarget || endFansBad) {
          const preEntryMods = new Map(W.scene.mods), preEntryGen = W.scene.gen;
          const e = padEntry(c, a, stub, endBreak, sd, priorUncoupled(br, u), reachedTarget ? r : null);
          if (e) {
            if (e.r !== r) zones = [];
            r = e.r; target = e.target; endBreak = e.endBreak;
          } else if (W.scene.gen !== preEntryGen) {
            restoreScene();
            for (const [k, g] of preEntryMods) W.scene.set(k, g);
          }
        }
      }
      return {centre:r.path, br, u, endBreak, zones, status:r.status, pushed:r.pushed, twisted:!!endBreak?.twisted, swap:endBreak?.swap || null,
        reached:!!endBreak && r.status !== "blocked" && dist(r.path[r.path.length - 1], target) < 1e-6, ms:now() - t0,
        _a:a, _target:target, _stub:stub, _stubBlocked:stubBlocked};
    }
    // The geometry of one leg, with the head merged into the last one.
    function legSpec(i, head) {
      const l = st.legs[i], last = i === st.legs.length - 1;
      let centre = l.centre ? l.centre.slice() : null, br = l.br || null, side = l.side, endBreak = l.endBreak || null;
      let base = {width:l.width, gap:l.gap}, zones = (l.zones || []).slice();
      if (last && head && !head.empty) {
        const L0 = centre ? pathLength(centre) : 0;
        if (!centre) { centre = head.centre; br = {...head.br, u:head.u}; side = head.br.side; base = {width:st.width, gap:st.gap}; }
        else {
          if (Math.abs(st.width - l.width) > 1e-9 || Math.abs(st.gap - l.gap) > 1e-9) {
            zones.push({s0:l.manualEnd || 0, s1:L0, width:l.width, gap:l.gap, kind:"manual"}); base = {width:st.width, gap:st.gap};
          }
          centre = simplify([...centre, ...head.centre.slice(1)]);
        }
        for (const z of head.zones || []) zones.push({...z, s0:z.s0 + L0, s1:z.s1 + L0});
        endBreak = head.endBreak;
      }
      return {l, last, centre, br, side, endBreak, base, zones};
    }
    // Builds both traces for every leg (anchored + head) as constant-width pieces.
    function traces(head) {
      const out = [];
      let lenP = 0, lenN = 0, unP = 0, unN = 0, coupled = 0, fanBad = false, copperBad = false, entry = null;
      const necks = [];
      for (let i = 0; i < st.legs.length; i++) {
        const l0 = st.legs[i];
        if (l0.bridge) {
          for (const q of l0.piecesP) lenP += pathLength(q.points);
          for (const q of l0.piecesN) lenN += pathLength(q.points);
          out.push({layer:l0.layer, width:l0.width, P:[], N:[], piecesP:l0.piecesP, piecesN:l0.piecesN, centre:[], head:false, minGap:st.gap});
          continue;
        }
        const sp = legSpec(i, head), {l, centre, br, side, endBreak} = sp;
        if (!centre || centre.length < 2 || !br) continue;
        const base = C.baseCorner(st.corner);
        const prof = sizeProfile(centre, sp.base, sp.zones, st.transition, st.taperSteps);
        // Offsets use the breakout midpoints as virtual neighbours so the mitres at
        // the coupled start and end match the fans.
        const pre = dist(br.m, prof.pts[0]) > 1e-9 ? [br.m] : [], post = endBreak && dist(endBreak.m, prof.pts[prof.pts.length - 1]) > 1e-9 ? [endBreak.m] : [];
        const ext = [...pre, ...prof.pts, ...post], dExt = [...pre.map(() => prof.d[0]), ...prof.d, ...post.map(() => prof.d[prof.d.length - 1])];
        let offP = offsetVar(ext, dExt.map(x => side * x)), offN = offsetVar(ext, dExt.map(x => -side * x));
        offP = offP.slice(pre.length, offP.length - post.length); offN = offN.slice(pre.length, offN.length - post.length);
        const w0 = prof.w[0], w1 = prof.w[prof.w.length - 1];
        let fanP = fan(l.sP, offP[0], br.u, base), fanN = fan(l.sN, offN[0], br.u, base);
        if (st.transition === "rounded") {
          fanP = fillet(fanP, 2 * w0, pts => fanClear(pts, P, w0, l.layer));
          fanN = fillet(fanN, 2 * w0, pts => fanClear(pts, N, w0, l.layer));
        }
        const build = (fanS, off, endFan) => {
          const pts = [], segW = [];
          const push = (q, w) => { if (pts.length && dist(q, pts[pts.length - 1]) <= 1e-12) return; if (pts.length) segW.push(qw(w)); pts.push(q); };
          for (const q of fanS) push(q, w0);
          for (let k = 1; k < off.length; k++) push(off[k], Math.min(prof.w[k - 1], prof.w[k]));
          if (endFan) for (const q of endFan.slice(1)) push(q, endBreak?.fanWidth || w1);
          return {pts, segW};
        };
        let eP = 0, eN = 0, bP = null, bN = null;
        if (endBreak) {
          const fw = endBreak.fanWidth || w1;
          bP = fan(endBreak.P, offP[offP.length - 1], endBreak.out, base).reverse(); bN = fan(endBreak.N, offN[offN.length - 1], endBreak.out, base).reverse();
          if (st.transition === "rounded") {
            bP = fillet(bP, 2 * w1, pts => fanClear(pts, P, fw, l.layer));
            bN = fillet(bN, 2 * w1, pts => fanClear(pts, N, fw, l.layer));
          }
          eP = pathLength(bP); eN = pathLength(bN);
          if (endBreak.entry) entry = {length:Math.max(eP, eN), P:eP, N:eN, width:fw};
          if (!fanBad) fanBad = !fanClear(bP, P, fw, l.layer) || !fanClear(bN, N, fw, l.layer);
        }
        const TP = build(fanP, offP, bP), TN = build(fanN, offN, bN);
        const tP = simplify(TP.pts), tN = simplify(TN.pts);
        // Each trace must clear the partner net's copper too (the centreline treats both as its own).
        if (!fanBad) fanBad = !fanClear(fanP, P, w0, l.layer) || !fanClear(fanN, N, w0, l.layer);
        unP += pathLength(fanP) + eP; unN += pathLength(fanN) + eN;
        coupled += pathLength(centre);
        lenP += pathLength(tP); lenN += pathLength(tN);
        const piecesP = piecesOf(TP.pts, TP.segW), piecesN = piecesOf(TN.pts, TN.segW);
        // Validate every offset piece (including outer bend miters) against board copper.
        // Earlier anchored legs were validated when anchored; re-check them only when scene shoves exist.
        if (!copperBad && (sp.last || W.scene.mods.size > 0)) {
          for (const q of piecesP) if (!pieceClear(q.points, P, q.width, l.layer, l.sP)) { copperBad = true; break; }
          if (!copperBad) for (const q of piecesN) if (!pieceClear(q.points, N, q.width, l.layer, l.sN)) { copperBad = true; break; }
        }
        for (const z of prof.zones) if (z.kind === "shrink" || z.narrow) necks.push({points:slice(centre, Math.max(0, z.s0), Math.min(pathLength(centre), z.s1)), width:z.width, gap:z.gap, layer:l.layer, length:Math.max(0, Math.min(pathLength(centre), z.s1) - Math.max(0, z.s0)), kind:z.kind || "manual"});
        out.push({layer:l.layer, width:prof.w.length ? Math.max(...prof.w) : l.width, P:tP, N:tN, piecesP, piecesN, centre, head:sp.last, minGap:Math.min(sp.base.gap, ...sp.zones.map(z => z.gap))});
      }
      // The pair's own clearance: P against N over every leg (anchored and head) and own vias.
      let pairGap = Infinity, pairAt = null, need = Infinity;
      const PP = [], NN = [];
      for (const t of out) {
        for (const q of t.piecesP) PP.push({...q, layer:t.layer});
        for (const q of t.piecesN) NN.push({...q, layer:t.layer});
        need = Math.min(need, Math.min(t.minGap, clrPN(t.layer)));
      }
      if (PP.length && NN.length) { const g = minGap(PP, NN); pairGap = g.gap; pairAt = g.at; }
      if (st.vias.length && (PP.length || NN.length)) {
        for (const v of st.vias) {
          const list = v.net === P ? NN : PP;
          for (const pt of C.viaParts(v)) for (const q of list) {
            const qli = C.layerIndex(q.layer);
            if (qli < pt.lo || qli > pt.hi) continue;
            const vp = finite(pt.x) && finite(pt.y) ? [pt.x, pt.y] : [v.x, v.y], h = (q.width + pt.diameter) / 2;
            for (let k = 1; k < q.points.length; k++) {
              const g = segmentDistance(q.points[k - 1], q.points[k], vp, vp) - h;
              if (g < pairGap) { pairGap = g; pairAt = vp; }
            }
          }
        }
      }
      const pairBad = st.mode !== "ignore" && pairGap < need - 1e-6;
      return {legs:out, lenP, lenN, unP, unN, coupled, fanBad, copperBad, necks, pairGap, pairNeed:need, pairAt, pairBad, entry};
    }
    // Half-size of the terminal copper at p (pad, via, or track end) on layer li.
    function extent(p, li) {
      const m = C.candidates(W, p[0], p[1], p[0], p[1], 1e-6, li, li); let e = 0;
      for (let i = 0; i < m; i++) {
        const f = W.qb[i];
        if (C.fdist(W, f, p[0], p[1], p[0], p[1]) > 1e-6) continue;
        const rec = W.own[f] >= 0 ? W.owners[W.own[f]] : null;
        e = Math.max(e, rec?.kind === "track" ? W.r[f] : Math.max((W.x1[f] - W.x0[f]) / 2, (W.y1[f] - W.y0[f]) / 2));
      }
      return e;
    }
    // Exact clearance of a single-net trace piece against real board copper (ignores W.own < 0).
    // When a trace leaves a tightly-pitched start pad whose partner start pad already lies within
    // clearance at the pad centre, exempt that partner start pad on the departing first segment only
    // when the segment does not approach it any closer than startPt.
    function pieceClear(pts, net, width, lay, startPt) {
      if (pts.length < 2 || pathLength(pts) < 1e-9) return true;
      const c = netContextFor(lay, width, net);
      const h = C.pathHit(c, pts, false);
      if (!h) return true;
      if (h.seg === 0 && startPt && dist(pts[0], startPt) < 1e-6 && st.startOwners?.has(W.own[h.f])) {
        const d0 = C.fdist(W, h.f, pts[0][0], pts[0][1], pts[0][0], pts[0][1]);
        const dSeg = C.fdist(W, h.f, pts[0][0], pts[0][1], pts[1][0], pts[1][1]);
        if (dSeg >= d0 - 1e-6) {
          c.exempt.add(h.f);
          const ok0 = C.segmentHit(c, pts[0][0], pts[0][1], pts[1][0], pts[1][1], false) < 0;
          c.exempt.clear();
          return ok0 && (pts.length <= 2 || !C.pathHit(c, pts.slice(1), false));
        }
      }
      return false;
    }
    // Exact clearance of an uncoupled fan for its own net (the partner net is an obstacle).
    function fanClear(pts, net, width, lay) {
      if (st.mode === "ignore") return true;
      return pieceClear(pts, net, width, lay);
    }
    // Computes the head for the cursor and resolves pair self-clearance and outer-bend miter clearance.
    function evaluate(p) {
      let r = compute(p), t = traces(r);
      // If an outer bend miter clips board copper, retry with miter-padded centreline (or auto-shrink).
      if (t.copperBad && !t.fanBad && r && !r.empty && st.mode !== "ignore" && r._a && r._target && C.clock() <= st.w0 + st.moveMs * 0.8) {
        const l = leg(), base = C.baseCorner(st.corner);
        const pad = Math.min(half(), Math.max(maxMiterProtrusion(r.centre, half()), half() * (base === "90" ? Math.SQRT2 - 1 : 1 / Math.cos(Math.PI / 8) - 1)) + 0.002);
        const qPad = Math.ceil(pad * 200) / 200;
        const savedMods = new Map(W.scene.mods);
        restoreScene();
        const cPad = contextFor(l.layer, st.gap, st.width, qPad);
        cPad.until = st.w0 + st.moveMs;
        const sb = !!r._stub && C.segmentHit(cPad, r._stub[0], r._stub[1], r._a[0], r._a[1], true) >= 0;
        const rp = centreRoute(cPad, sb && (st.mode === "walkaround" || st.mode === "stop") ? r._stub : r._a, r._target, sb && (st.mode === "walkaround" || st.mode === "stop") ? null : r._stub, sb && st.mode !== "walkaround" && st.mode !== "stop");
        const reachedP = !!r.endBreak && rp.status !== "blocked" && dist(rp.path[rp.path.length - 1], r._target) < 1e-6;
        let r2 = {...r, centre:rp.path, status:rp.status, pushed:rp.pushed, zones:[], endBreak:reachedP ? r.endBreak : null, reached:reachedP};
        let t2 = traces(r2);
        let accepted = !t2.copperBad && !t2.pairBad && !t2.fanBad && (rp.status === "ok" || rp.status === "pushed" || st.mode === "stop");
        if (!accepted && st.autoShrink && C.clock() <= st.w0 + st.moveMs) {
          const s = shrinkRoute(context(), r._a, r._target, r._stub, {path:r.centre, status:"blocked"}, C.layerIndex(l.layer), true);
          if (s) {
            const reachedS = !!r.endBreak && s.r.status !== "blocked" && dist(s.r.path[s.r.path.length - 1], r._target) < 1e-6;
            const rS = {...r, centre:s.r.path, status:s.r.status, pushed:s.r.pushed, zones:s.zones, endBreak:reachedS ? r.endBreak : null, reached:reachedS};
            const tS = traces(rS);
            if (!tS.copperBad && !tS.pairBad && !tS.fanBad) { r2 = rS; t2 = tS; accepted = true; }
          }
        }
        if (accepted) { r = r2; t = t2; }
        else { restoreScene(); for (const [k, g] of savedMods) W.scene.set(k, g); }
      }
      if (t.pairBad && r && !r.empty) {
        // Longest clean prefix of the head, by bisection on its vertex count.
        const full = r.centre, trial = k => {
          const c = full.slice(0, k), r2 = {...r, centre:c, endBreak:null, reached:false, status:r.status === "ok" ? "blocked" : r.status, zones:(r.zones || []).filter(z => z.s0 < pathLength(c))};
          return {r2, t2:traces(r2)};
        };
        let lo = 1, hi = full.length, good = null;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1, x = trial(mid);
          if (x.t2.pairBad) hi = mid; else { lo = mid; good = x; }
        }
        if (good) { r = good.r2; t = good.t2; }
      }
      if (r && !r.empty && ((st.mode !== "ignore" && (t.pairBad || t.fanBad || t.copperBad)) || (st.mode === "ignore" && t.copperBad))) r = {...r, status:"violation", pairViolation:t.pairBad};
      return {r, t};
    }
    function result(r, t) {
      t = t || traces(r);
      const preview = [];
      for (const l of t.legs) {
        for (const q of l.piecesP) preview.push({points:q.points, width:q.width, layer:l.layer, net:P, head:l.head});
        for (const q of l.piecesN) preview.push({points:q.points, width:q.width, layer:l.layer, net:N, head:l.head});
      }
      const {pushed, hidden} = C.sceneOverlays(W);
      let status = r && !r.empty ? ((t.fanBad || t.copperBad) && r.status === "ok" ? "violation" : r.status) : "ok";
      if (t.pairBad) status = "violation";
      const shrinkLen = t.necks.filter(n => n.kind === "shrink").reduce((s, n) => s + n.length, 0);
      const shrinkNecks = t.necks.filter(n => n.kind === "shrink");
      const shrink = {enabled:st.autoShrink, active:shrinkNecks.length > 0, zones:shrinkNecks.length, length:shrinkLen,
        width:shrinkNecks.length ? Math.min(...shrinkNecks.map(n => n.width)) : st.width, gap:shrinkNecks.length ? Math.min(...shrinkNecks.map(n => n.gap)) : st.gap};
      shrink.text = shrink.active ? "Auto-shrink " + num(shrink.width) + "/" + len(shrink.gap) + " over " + len(shrinkLen, 2) : "";
      const notes = [];
      if (shrink.text) notes.push(shrink.text);
      if (t.entry) notes.push("Pad entry " + len(t.entry.length) + " uncoupled" + (finite(st.maxUncoupled) ? " (max " + num(st.maxUncoupled) + ")" : "") + (t.entry.width < st.width - 1e-9 ? " · neck-down " + len(t.entry.width) : ""));
      if (r && r.twisted && !globalThis.WafflePinSwap) globalThis.WaffleLazy?.need?.("WafflePinSwap")?.catch?.(e => globalThis.WaffleNavHost?.info?.(e.message));
      if (r && r.twisted) notes.push(P + " and " + N + " arrive crossed at these pads: swap the pins (Edit › Swap › Pin swap) or cross over on another layer");
      if (t.pairBad) notes.push("Pair gap " + len(t.pairGap) + " < " + len(t.pairNeed));
      return {preview, centre:t.legs.map(l => l.centre), vias:C.previewVias(st.vias), pushed, hidden,
        status, reached:!!(r && r.reached) && status !== "violation", breakoutOk:!t.fanBad,
        lengthP:t.lenP, lengthN:t.lenN, skew:t.lenP - t.lenN, uncoupledP:t.unP, uncoupledN:t.unN,
        uncoupled:Math.max(t.unP, t.unN), uncoupledOk:Math.max(t.unP, t.unN) <= st.maxUncoupled + 1e-9, coupledLength:t.coupled,
        gap:st.gap, width:st.width, pitch:st.gap + st.width, layer:leg().layer, mode:st.mode, corner:st.corner,
        modeName:C.MODE_NAMES[st.mode], cornerName:C.CORNER_NAMES[st.corner], transition:st.transition, transitionName:TRANSITION_NAMES[st.transition],
        shrink, entry:t.entry, crossed:r && r.twisted ? {...(r.swap || r.endBreak?.swap || {})} : null, necks:t.necks, pairGap:t.pairGap, pairOk:!t.pairBad, notes, statusName:STATUS_NAMES[status] || status, ...r?.timeout ? {timeout:true, statusText:r.statusText} : {},
        ms:r ? r.ms : 0, pair:{...pair}};
    }
    const pushUndo = l => st.undo.push({legs:st.legs.length, centre:l.centre ? l.centre.slice() : null, br:l.br, side:l.side, dir:l.dir, base:new Map(st.base), vias:st.vias.length,
      endBreak:l.endBreak, zones:(l.zones || []).slice(), width:l.width, gap:l.gap, manualEnd:l.manualEnd || 0,
      stWidth:st.width, stWidth0:st.width0, stGap:st.gap, stMinWidth:st.minWidth, stMinGap:st.minGap, stMaxUncoupled:st.maxUncoupled});
    const api = {
      get state() { return {mode:st.mode, corner:st.corner, layer:leg().layer, width:st.width, gap:st.gap, via:{...st.via}, pair:{...pair}, autoShrink:st.autoShrink, transition:st.transition,
        minWidth:shrinkLimits().w, minGap:shrinkLimits().g, arcRadius:st.arcRadius, anchors:st.undo.length}; },
      move(p) {
        // The same point again reuses the last result while nothing changed (no work per snap cell).
        const m = st.memo;
        if (m && m.last === st.last && m.via === st.via && m.gen === W.scene.gen && st.cursor && st.cursor[0] === p[0] && st.cursor[1] === p[1]) return m.out;
        st.cursor = [p[0], p[1]]; const e = evaluate(st.cursor); st.last = e.r;
        const out = result(e.r, e.t); st.memo = {last:st.last, via:st.via, gen:W.scene.gen, out}; return out;
      },
      click() {
        if (!st.last && st.cursor) st.last = evaluate(st.cursor).r;
        const r = st.last; if (!r || r.empty || !r.centre || r.centre.length < 2) return {anchored:false, done:false};
        if (r.status === "violation" && st.mode !== "ignore") return {anchored:false, done:false, status:"violation", message:"The pair would violate its own gap or clearance here."};
        const l = leg();
        pushUndo(l);
        const L0 = l.centre ? pathLength(l.centre) : 0;
        if (!l.centre) { l.centre = r.centre; l.br = {...r.br, u:r.u}; l.side = r.br.side; l.dir = r.u; l.width = st.width; l.gap = st.gap; }
        else {
          if (Math.abs(st.width - l.width) > 1e-9 || Math.abs(st.gap - l.gap) > 1e-9) {
            l.zones.push({s0:l.manualEnd || 0, s1:L0, width:l.width, gap:l.gap, kind:"manual"}); l.manualEnd = L0; l.width = st.width; l.gap = st.gap;
          }
          l.centre = simplify([...l.centre, ...r.centre.slice(1)]);
        }
        for (const z of r.zones || []) l.zones.push({...z, s0:z.s0 + L0, s1:z.s1 + L0});
        l.endBreak = r.endBreak;
        st.base = new Map(W.scene.mods); st.bendLockedAt = null; st.last = null;
        return {anchored:true, done:r.reached, status:r.status};
      },
      back() {
        const u = st.undo.pop(); if (!u) return false;
        st.legs.length = u.legs; const l = leg();
        Object.assign(l, {centre:u.centre, br:u.br, side:u.side, dir:u.dir, endBreak:u.endBreak, zones:u.zones, width:u.width, gap:u.gap, manualEnd:u.manualEnd});
        st.width = u.stWidth; if (u.stWidth0 !== undefined) st.width0 = u.stWidth0; st.gap = u.stGap;
        if (u.stMinWidth !== undefined) st.minWidth = u.stMinWidth;
        if (u.stMinGap !== undefined) st.minGap = u.stMinGap;
        if (u.stMaxUncoupled !== undefined) st.maxUncoupled = u.stMaxUncoupled;
        st.base = u.base; st.vias.length = u.vias; st.bendLockedAt = null;
        st.last = null; ctx = null; if (st.cursor) st.last = evaluate(st.cursor).r;
        return true;
      },
      // Drops a via for each net at the head, side by side, and continues on `next`.
      switchLayer(next, style) {
        if (C.layerIndex(next) < 0 || next === leg().layer) return {ok:false, message:"Choose another copper layer."};
        if (rules.allowsLayer && (!rules.allowsLayer(P, next) || !rules.allowsLayer(N, next))) return {ok:false, message:"Layer " + next + " is not allowed for routing."};
        const saved = saveState();
        if (st.last && !st.last.empty && st.last.centre && st.last.centre.length > 1) {
          const c = api.click();
          if (!c.anchored && c.status === "violation") { restoreState(saved); return {ok:false, message:c.message}; }
        }
        restoreScene();
        const l = leg();
        if (!l.centre || l.centre.length < 2) { restoreState(saved); return {ok:false, message:"Route the pair before changing layers."}; }
        const v = style && finite(style.diameter) ? {...style, drill:finite(style.drill) ? style.drill : style.diameter / 2} : st.via;
        const a = l.centre[l.centre.length - 1], b = l.centre[l.centre.length - 2], len = dist(a, b);
        if (len < 1e-9) { restoreState(saved); return {ok:false, message:"Route the pair before changing layers."}; }
        const u = [(a[0] - b[0]) / len, (a[1] - b[1]) / len], n = [-u[1], u[0]];
        const spanP = C.viaSpan(board, l.layer, next, C.hdiRuleHints(rules, P, defs, o));
        const spanN = C.viaSpan(board, l.layer, next, C.hdiRuleHints(rules, N, defs, o));
        const partsP = C.viaParts(spanP, v), partsN = C.viaParts(spanN, v);
        const h2h = Math.max(C.holeGapFor(rules, P), C.holeGapFor(rules, N));
        const vDia = Math.max(C.spanDia(spanP, v.diameter), C.spanDia(spanN, v.diameter)), vDrill = Math.max(C.spanDrill(spanP, v.drill), C.spanDrill(spanN, v.drill));
        let pitch = Math.max(st.gap + st.width, vDia + clrPN(l.layer), h2h > 0 ? vDrill + h2h : 0);
        for (const ptP of partsP) for (const ptN of partsN) {
          if (Math.max(ptP.lo, ptN.lo) > Math.min(ptP.hi, ptN.hi)) continue;
          pitch = Math.max(pitch, ptP.diameter / 2 + ptN.diameter / 2 + C.viaPairClearance(board, defs, rules, P, N, ptP, ptN, a));
          if (h2h > 0) pitch = Math.max(pitch, (ptP.drill + ptN.drill) / 2 + h2h);
        }
        const q = [a[0] + u[0] * Math.max(0, pitch / 2 - half()), a[1] + u[1] * Math.max(0, pitch / 2 - half())];
        const vP = [q[0] + n[0] * l.side * pitch / 2, q[1] + n[1] * l.side * pitch / 2], vN = [q[0] - n[0] * l.side * pitch / 2, q[1] - n[1] * l.side * pitch / 2];
        const pOpts = {ignore:st.mode === "ignore", width:st.width, widthOverride:true, corner:st.corner, existingVias:st.vias, nextLayer:next};
        const ownClear = (pp, pn) => {
          if (st.mode === "ignore") return true;
          const spP = pp.parts ? {...spanP, parts:pp.parts} : spanP, spN = pn.parts ? {...spanN, parts:pn.parts} : spanN;
          return C.viaClearsOwnVias(board, defs, rules, P, pp.pos, v, spP, st.vias) && C.viaClearsOwnVias(board, defs, rules, N, pn.pos, v, spN, st.vias);
        };
        let placedP, placedN;
        if (spanP.staggered || spanN.staggered) {
          const dirs = C.staggerDirs(u, st.corner);
          const pList = spanP.staggered ? dirs.map(d => C.placeSpan(W, rules, idP, P, v, vP, spanP, u, {...pOpts, dirs:[d]})) : [C.placeSpan(W, rules, idP, P, v, vP, spanP, u, pOpts)];
          const nList = spanN.staggered ? dirs.map(d => C.placeSpan(W, rules, idN, N, v, vN, spanN, u, {...pOpts, dirs:[d]})) : [C.placeSpan(W, rules, idN, N, v, vN, spanN, u, pOpts)];
          const bridgeGapOK = (pp, pn) => {
            if (st.mode === "ignore" || !(st.minGap > 0)) return true;
            for (const l1 of pp.links || []) for (const l2 of pn.links || []) {
              if (l1.layer !== l2.layer) continue;
              const d = Math.sqrt(C.segSeg2(l1.points[0][0], l1.points[0][1], l1.points[1][0], l1.points[1][1], l2.points[0][0], l2.points[0][1], l2.points[1][0], l2.points[1][1]));
              if (d < (l1.width + l2.width) / 2 + st.minGap - 2e-6) return false;
            }
            return true;
          };
          const pairFits = (pp, pn) => pp?.ok && pn?.ok && C.spansClear(rules, [{net:P, span:spanP, placed:pp}, {net:N, span:spanN, placed:pn}], v, {ignore:st.mode === "ignore"}) && bridgeGapOK(pp, pn) && ownClear(pp, pn);
          // Prefer placing both staggered vias in the same direction (zero skew, symmetric geometry).
          if (spanP.staggered && spanN.staggered) {
            for (let i = 0; i < dirs.length && !placedP; i++) if (pairFits(pList[i], nList[i])) { placedP = pList[i]; placedN = nList[i]; }
            if (!placedP) {
              const asym = [];
              for (let i = 0; i < dirs.length; i++) if (pList[i]?.ok) for (let j = 0; j < dirs.length; j++) if (i !== j && nList[j]?.ok) {
                const dot = dirs[i][0] * dirs[j][0] + dirs[i][1] * dirs[j][1];
                asym.push([i, j, -dot, i + j]);
              }
              asym.sort((a, b) => a[2] - b[2] || a[3] - b[3]);
              for (const [i, j] of asym) if (pairFits(pList[i], nList[j])) { placedP = pList[i]; placedN = nList[j]; break; }
            }
          } else {
            for (let i = 0; i < pList.length && !placedP; i++) for (let j = 0; j < nList.length && !placedP; j++)
              if (pairFits(pList[i], nList[j])) { placedP = pList[i]; placedN = nList[j]; }
          }
          if (!placedP) {
            const anyLegal = pList.some(x => x.legalSize) && nList.some(x => x.legalSize);
            const denied = [...pList, ...nList].find(x => x.denial)?.denial;
            restoreState(saved);
            if (!anyLegal) return {ok:false, message:"No shared via of this diameter and drill meets the member nets' design rules."};
            if (denied) return {ok:false, message:Waffle.units.sentence(denied, o.unit)};
            return {ok:false, message:"No room for the pair's vias here."};
          }
        } else {
          placedP = C.placeSpan(W, rules, idP, P, v, vP, spanP, u, pOpts);
          const viaP = placedP.ok ? [C.makeViaRecord(placedP.pos, v, placedP.parts ? {...spanP, parts:placedP.parts} : spanP, P)] : [];
          placedN = C.placeSpan(W, rules, idN, N, v, vN, spanN, u, {...pOpts, existingVias:[...st.vias, ...viaP]});
          if (!placedP.ok || !placedN.ok) {
            restoreState(saved);
            if (!placedP.legalSize || !placedN.legalSize) return {ok:false, message:"No shared via of this diameter and drill meets the member nets' design rules."};
            if (placedP.denial || placedN.denial) return {ok:false, message:Waffle.units.sentence(placedP.denial || placedN.denial, o.unit)};
            if (placedP.tooClose || placedN.tooClose) return {ok:false, message:"Too close to another via of this route."};
            return {ok:false, message:"No room for the pair's vias here."};
          }
          if (!C.spansClear(rules, [{net:P, span:spanP, placed:placedP}, {net:N, span:spanN, placed:placedN}], v, {ignore:st.mode === "ignore"})) {
            restoreState(saved);
            return {ok:false, message:"No room for the pair's vias here."};
          }
          if (!ownClear(placedP, placedN)) {
            restoreState(saved);
            return {ok:false, message:"Too close to another via of this route."};
          }
        }
        pushUndo(l);
        // The coupled section runs on to the via pair; each trace ends on its via.
        l.endBreak = {P:placedP.pos, N:placedN.pos, m:q, c0:a, out:[-u[0], -u[1]]};
        const recSpanP = placedP.parts ? {...spanP, parts:placedP.parts} : spanP;
        const recSpanN = placedN.parts ? {...spanN, parts:placedN.parts} : spanN;
        st.vias.push(
          {...C.makeViaRecord(placedP.pos, v, recSpanP, P), end:placedP.end},
          {...C.makeViaRecord(placedN.pos, v, recSpanN, N), end:placedN.end}
        );
        const bridgeByLayer = new Map();
        for (const [links, isP] of [[placedP.links || [], true], [placedN.links || [], false]]) {
          for (const lk of links) {
            if (!bridgeByLayer.has(lk.layer)) bridgeByLayer.set(lk.layer, {piecesP:[], piecesN:[], width:lk.width});
            const entry = bridgeByLayer.get(lk.layer);
            (isP ? entry.piecesP : entry.piecesN).push({points:lk.points, width:lk.width});
          }
        }
        for (const [lay, b] of bridgeByLayer) st.legs.push({layer:lay, bridge:true, width:b.width, piecesP:b.piecesP, piecesN:b.piecesN, centre:null, zones:[]});
        applyLayerRules(next);
        st.legs.push(newLeg(next, placedP.end, placedN.end));
        st.bendLockedAt = null;
        st.last = null; ctx = null; if (st.cursor) st.last = evaluate(st.cursor).r;
        return {ok:true, vias:[placedP.pos, placedN.pos], layer:next};
      },
      // Altium "2": a via pair at the head; the pair continues on the next copper layer.
      addVia(style) {
        const l = leg(), cur = l.layer, at = (l.centre || st.last?.centre)?.at(-1);
        const ls = RT.routingLayers(board, defs, rules, [P, N], at);
        const next = ls.find(x => C.layerIndex(x) > C.layerIndex(cur)) || ls.find(x => x !== cur);
        if (!next) return {ok:false, message:"No other routing layer is available."};
        const r = api.switchLayer(next, style);
        return r.ok ? {...r, message:"Via pair · " + next} : r;
      },
      presets() {
        const lay = leg().layer, curDp = rules.diffPair(P, N, pair.name, lay);
        const pr = RT.presets(board, P, lay, {defs, rules:o.rules, project:o.project, nets:[P, N]}), lim = shrinkLimits();
        const lo = Math.min(lim.w, curDp.width, st.width, st.width0), hi = finite(curDp.maxWidth) ? Math.max(curDp.maxWidth, curDp.width) : pr.maxWidth;
        const widths = [...new Set([...pr.widths, curDp.width, st.width].filter(w => w >= lo - 1e-9 && w <= hi + 1e-9).map(w => +w.toFixed(4)))].sort((a, b) => a - b);
        return {...pr, widths, preferredWidth:curDp.width};
      },
      nextWidth(step = 1) { const list = api.presets().widths; return list.length ? api.setWidth(C.cycleWidthPreset(list, st.width, step)) : st.width; },
      nextVia(step = 1) { const list = api.presets().vias; return list.length ? api.setVia(C.cycleViaPreset(list, st.via, step)) : {...st.via}; },
      cycleMode(step = 1) { st.mode = C.MODES[(C.MODES.indexOf(st.mode) + C.MODES.length + step) % C.MODES.length]; st.last = null; return st.mode; },
      cycleCorner(step = 1) { st.corner = C.CORNERS[(C.CORNERS.indexOf(st.corner) + C.CORNERS.length + step) % C.CORNERS.length]; st.last = null; return st.corner; },
      toggleBend() { st.bend = !st.bend; st.bendLockedAt = leg().centre?.at(-1) || "__start__"; st.last = null; return st.bend; },
      toggleAutoShrink() { st.autoShrink = !st.autoShrink; st.last = null; return st.autoShrink; },
      setAutoShrink(v) { st.autoShrink = !!v; st.last = null; return st.autoShrink; },
      cycleTransition(step = 1) { st.transition = TRANSITIONS[(TRANSITIONS.indexOf(st.transition) + TRANSITIONS.length + step) % TRANSITIONS.length]; st.last = null; return st.transition; },
      setTransition(t) { if (TRANSITIONS.includes(t)) st.transition = t; st.last = null; return st.transition; },
      setMode(m) { if (C.MODES.includes(m)) st.mode = m; st.last = null; return st.mode; },
      setCorner(c) { if (C.CORNERS.includes(c)) st.corner = c; st.last = null; return st.corner; },
      setWidth(w) { if (finite(w) && w > 0) { st.width = w; st.widthOverride = true; } st.last = null; return st.width; },
      setGap(g) { if (finite(g) && g > 0) { st.gap = g; st.gapOverride = true; } st.last = null; return st.gap; },
      setArcRadius(r) { st.arcRadius = finite(r) && r > 0 ? r : null; st.last = null; return st.arcRadius; },
      setVia(v) { if (v && finite(v.diameter)) st.via = {diameter:v.diameter, drill:finite(v.drill) ? v.drill : v.diameter / 2}; return {...st.via}; },
      commit(opt = {}) {
        if (opt.head && st.last && !st.last.empty) api.click();
        restoreScene();
        const t = traces(null), idOf = opt.makeId || (() => Waffle.id());
        if (!opt.keepScene) W.scene.reset();
        const add = [];
        for (const l of t.legs) for (const [list, net] of [[l.piecesP, P], [l.piecesN, N]]) for (const q of list) {
          const points = C.trackPoints(q.points);
          if (points.length > 1) add.push({id:idOf(), kind:"track", points, width:q.width, layer:l.layer, net});
        }
        for (const v of st.vias) add.push(...C.viaItems(v, idOf, v.net));
        const modify = add.length ? C.sceneModifications(W, st.base) : [];
        return {add, remove:[], modify, lengthP:t.lenP, lengthN:t.lenN, skew:t.lenP - t.lenN, pairGap:t.pairGap, pairOk:!t.pairBad};
      },
      cancel() { W.scene.reset(); st.last = null; st.bendLockedAt = null; st.legs.length = 1; Object.assign(st.legs[0], {centre:null, dir:null, br:null, side:0, endBreak:null, zones:[], manualEnd:0}); st.vias.length = 0; st.base = new Map(); st.undo.length = 0; },
      world:W
    };
    return api;
  }
  // ------------------------------------------------------------ retrace and gloss
  // Shifts each segment of a polyline by its own signed left offset; vertices are the
  // intersections of consecutive shifted lines (mitred joins, clamped on sharp angles).
  const shiftPolyline = (pts, offs) => C.offsetPolyline(pts, offs, {mode:"miter", radialClamp:5});
  // From `from` onto the polyline `line` over length L: a 45° ramp ("mitered"), an
  // S-curve ("rounded") or a jog ("step"). Returns {points, ramp:index of the ramp end}.
  function rampOnto(from, line, style, steps) {
    const q0 = line[0], off = [from[0] - q0[0], from[1] - q0[1]], m = Math.hypot(off[0], off[1]);
    if (m < 1e-9) return {points:line.slice(), end:0};
    const total = pathLength(line);
    let L = style === "step" ? 1e-4 : Math.max(m, 0.01) * (style === "rounded" ? 2.5 : 1);
    L = Math.min(L, total * 0.45);
    const cum = cumulative(line), n = style === "rounded" ? Math.max(5, steps + 1) : Math.max(1, steps);
    const pts = [[from[0], from[1]]];
    for (let k = 1; k <= n; k++) {
      const t = k / n, q = pointAt(line, cum, L * t), g = ease(t, style === "rounded" ? "rounded" : "mitered");
      pts.push([q[0] + off[0] * (1 - g), q[1] + off[1] * (1 - g)]);
    }
    const end = pts.length - 1;
    for (let i = 1; i < line.length; i++) if (cum[i] > L + 1e-9) pts.push(line[i]);
    return {points:pts, end, L};
  }
  // Coupled partner segment of segment a-b among indexed `others` (same layer, other net).
  function partnerSegIndex(others, maxSep) {
    const segs = [];
    for (const t of others) for (let m = 1; m < t.points.length; m++) { const q0 = t.points[m - 1], q1 = t.points[m], ql = dist(q0, q1); if (ql >= 1e-9) segs.push({track:t, m:m - 1, q0, q1, ql}); }
    // Lateral offset is measured at q0; with |sin theta| <= 0.02, drift along q0-q1 is <= 0.02 * ql.
    const spatial = segs.length > 16 && globalThis.WaffleSpatial?.create
      ? globalThis.WaffleSpatial.create(segs, s => { const d = 0.02 * s.ql + 1e-5; return [Math.min(s.q0[0], s.q1[0]) - d, Math.min(s.q0[1], s.q1[1]) - d, Math.max(s.q0[0], s.q1[0]) + d, Math.max(s.q0[1], s.q1[1]) + d]; }, Math.max(1, maxSep * 2)) : null;
    return {segs, spatial};
  }
  function partnerSeg(a, b, idx, maxSep) {
    const L = dist(a, b); if (L < 1e-9 || !idx) return null;
    const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L, pad = maxSep + 1e-5;
    const cands = idx.spatial ? idx.spatial.query([Math.min(a[0], b[0]) - pad, Math.min(a[1], b[1]) - pad, Math.max(a[0], b[0]) + pad, Math.max(a[1], b[1]) + pad]) : idx.segs;
    let best = null;
    for (const {track:t, m, q0, q1, ql} of cands) {
      if (Math.abs(ux * (q1[1] - q0[1]) - uy * (q1[0] - q0[0])) / ql > 0.02) continue;
      const lat = (q0[0] - a[0]) * -uy + (q0[1] - a[1]) * ux, sep = Math.abs(lat);
      if (sep > maxSep) continue;
      const p0 = (q0[0] - a[0]) * ux + (q0[1] - a[1]) * uy, p1 = (q1[0] - a[0]) * ux + (q1[1] - a[1]) * uy;
      if (Math.min(L, Math.max(p0, p1)) - Math.max(0, Math.min(p0, p1)) < Math.min(0.5 * L, 0.5 * ql) - 1e-9) continue;
      if (!best || sep < best.sep - 1e-9) best = {track:t, m, sep, side:lat >= 0 ? 1 : -1, dir:(q1[0] - q0[0]) * ux + (q1[1] - q0[1]) * uy > 0 ? 1 : -1};
    }
    return best;
  }
  function pairOf(board, o) {
    if (o.pair && o.pair.positive) return o.pair;
    if (typeof o.pair === "string") { const p = pairs(board, o).find(x => x.name === o.pair) || find(board, o.pair, o); if (p) return p; }
    if (o.net) return find(board, o.net, o);
    for (const id of o.ids || []) { const t = (board.items || []).find(i => i.id === id); if (t && t.net) { const p = find(board, t.net, o); if (p) return p; } }
    return null;
  }
  const GAP_MODES = ["min", "max", "preferred", "current", "custom"];
  const GAP_MODE_NAMES = {min:"Minimum gap", max:"Maximum gap", preferred:"Preferred gap", current:"Keep current gap", custom:"Custom gap"};
  // Re-traces routed pair(s) at a new gap (and optionally width), keeping each centreline.
  // Coupled runs move symmetrically; their ends ramp from the unchanged breakouts with
  // mitered or rounded transitions. Validated against the board; returns an edit plan.
  function retrace(board, defs, o = {}) {
    const t0 = now();
    const targetPairs = [];
    if (o.pair || o.net) {
      const p = pairOf(board, o);
      if (p) targetPairs.push(p);
    } else if (o.ids && o.ids.length) {
      const seenP = new Set(), byId = new Map((board.items || []).map(i => [i.id, i])), pByNet = pairIndex(board, o);
      for (const id of o.ids) {
        const t = byId.get(id);
        if (!t || !t.net) continue;
        const p = pByNet.get(t.net);
        if (p) {
          const pk = p.positive + "\0" + p.negative;
          if (!seenP.has(pk)) { seenP.add(pk); targetPairs.push(p); }
        }
      }
    }
    if (!targetPairs.length) throw Error("Choose tracks of a differential pair to retrace.");
    const gapMode = GAP_MODES.includes(o.gapMode) ? o.gapMode : finite(o.gap) ? "custom" : "preferred";
    if (gapMode === "custom" && !(o.gap > 0)) throw Error("Enter a custom gap.");
    const style = TRANSITIONS.includes(o.transition) ? o.transition : "mitered", steps = finite(o.taperSteps) ? Math.max(1, o.taperSteps | 0) : 3;
    const W = C.worldFor(board, defs, o), rules = C.rulesFor(board, o.rules, o.project, defs);
    const ids = o.ids && o.ids.length ? new Set(o.ids) : null;
    const newPts = new Map(), failed = [];
    const pairWork = [];
    let totalRuns = 0, gapUsed = null;
    const tracksByNetLayer = new Map(), tracksByNet = new Map(), push = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
    for (const i of board.items || []) {
      if (i.kind !== "track" || !i.net || !Array.isArray(i.points) || i.points.length <= 1 || i.locked || isArcTrack(i)) continue;
      push(tracksByNet, i.net, i); push(tracksByNetLayer, i.net + "\0" + i.layer, i);
    }
    for (const pair of targetPairs) {
      const P = pair.positive, N = pair.negative;
      const pTracks = tracksByNet.get(P) || [];
      const runs = [];
      let pairGapUsed = null;
      const nIdxByLayer = new Map();
      for (const T of pTracks) {
        const dp = rules.diffPair(P, N, pair.name, T.layer);
        const others = tracksByNetLayer.get(N + "\0" + T.layer) || [];
        const maxSep = Math.max(finite(dp.maxGap) ? dp.maxGap * 1.5 : 0, dp.gap * 3, 0.5) + 2 * T.width;
        let nIdx = nIdxByLayer.get(T.layer);
        if (!nIdx) nIdxByLayer.set(T.layer, nIdx = partnerSegIndex(others, maxSep));
        const segs = [];
        for (let j = 1; j < T.points.length; j++) segs.push(partnerSeg(T.points[j - 1], T.points[j], nIdx, maxSep));
        // Runs of coupled segments whose partners are consecutive segments of one N track.
        for (let j = 0; j < segs.length;) {
          if (!segs[j]) { j++; continue; }
          let k = j;
          while (k + 1 < segs.length && segs[k + 1] && segs[k + 1].track === segs[j].track && segs[k + 1].m - segs[k].m === segs[j].dir && segs[k + 1].side === segs[j].side) k++;
          if (k === j && segs.length > 1 && dist(T.points[j], T.points[j + 1]) < 1e-6) { j++; continue; }
          runs.push({T, j, k, partner:segs[j].track, m0:segs[j].m, m1:segs[k].m, dir:segs[j].dir, side:segs[j].side, segs:segs.slice(j, k + 1), dp});
          j = k + 1;
        }
      }
      const activeRuns = [];
      for (const run of runs) {
        const {T, j, k, partner, side, dp} = run;
        if (ids && !ids.has(partner.id) && !ids.has(T.id)) continue;
        activeRuns.push(run);
        const Prun = T.points.slice(j, k + 2);
        const wP = finite(o.width) ? o.width : T.width, wN = finite(o.width) ? o.width : partner.width, wOld = (T.width + partner.width) / 2, wNew = (wP + wN) / 2;
        const cur = run.segs.map(s => s.sep - wOld);
        const target = gapMode === "min" ? dp.minGap : gapMode === "max" ? (finite(dp.maxGap) ? dp.maxGap : dp.gap) : gapMode === "preferred" ? dp.gap : gapMode === "custom" ? o.gap : null;
        if (pairGapUsed == null && target != null) pairGapUsed = target;
        if (gapUsed == null && target != null) gapUsed = target;
        const centre = shiftPolyline(Prun, run.segs.map(s => side * s.sep / 2));
        const half = run.segs.map((s, i) => ((target ?? cur[i]) + wNew) / 2);
        let nP = shiftPolyline(centre, half.map(h => -side * h)), nN = shiftPolyline(centre, half.map(h => side * h));
        // N in its own vertex order.
        const nIdx0 = run.dir > 0 ? run.m0 : run.m0 + 1, nIdx1 = run.dir > 0 ? run.m1 + 1 : run.m1;
        const Nrun = run.dir > 0 ? partner.points.slice(nIdx0, nIdx1 + 1) : partner.points.slice(nIdx1, nIdx0 + 1).reverse();
        const fit = (orig, line) => {
          let a = rampOnto(orig[0], line, style, steps), pts = a.points;
          const b = rampOnto(orig[orig.length - 1], pts.slice().reverse(), style, steps);
          return b.points.reverse();
        };
        const fP = fit(Prun, nP), fN = fit(Nrun, nN);
        const spliced = (Tr, from, to, mid, wNew2) => {
          const prev = newPts.get(Tr.id) || {pts:Tr.points.map(p => [p[0], p[1]]), segW:Tr.points.slice(1).map(() => Tr.width), map:Tr.points.map((_, i) => i), T:Tr, pair};
          const a = prev.map[from], b = prev.map[to];
          if (a == null || b == null) return false;
          const midW = mid.slice(1).map(() => qw(wNew2));
          // Width tapers over the ramps (first and last `steps` segments when widths differ).
          if (Math.abs(wNew2 - Tr.width) > 1e-9) {
            const n = midW.length, r = Math.min(steps, Math.floor(n / 2));
            for (let i = 0; i < r; i++) { const f = (i + 0.5) / r, w = qw(Tr.width + (wNew2 - Tr.width) * f); midW[i] = w; midW[n - 1 - i] = w; }
          }
          const pts = [...prev.pts.slice(0, a), ...mid, ...prev.pts.slice(b + 1)];
          const segW = [...prev.segW.slice(0, a), ...midW, ...prev.segW.slice(b)];
          const shift = mid.length - (b - a + 1), map = prev.map.map(x => x == null ? null : x <= a ? x : x >= b ? x + shift : null);
          newPts.set(Tr.id, {pts, segW, map, T:Tr, pair});
          return true;
        };
        const iN = run.dir > 0 ? [nIdx0, nIdx1] : [nIdx1, nIdx0];
        if (!spliced(T, j, k + 1, fP, wP) || !spliced(partner, iN[0], iN[1], run.dir > 0 ? fN : fN.slice().reverse(), wN)) failed.push({id:T.id, reason:"Overlapping runs"});
      }
      totalRuns += activeRuns.length;
      pairWork.push({pair, runs:activeRuns, gapUsed:pairGapUsed});
    }
    // Validate: the new copper against the board (without exempting partner pads/vias/untouched tracks), and P against N.
    W.scene.reset();
    for (const id of newPts.keys()) { const ow = W.ownerById.get(id); if (ow != null) W.scene.set(ow, {kind:"track", points:[[1e9, 1e9]], width:0, layer:W.owners[ow].item.layer, net:W.owners[ow].net}); }
    const add = [], modify = [], idOf = o.makeId || (() => Waffle.id());
    let bad = null, minPairGap = Infinity;
    for (const pw of pairWork) {
      const {pair, runs, gapUsed:pGapUsed} = pw, P = pair.positive, N = pair.negative;
      const idP = W.netIds.has(P) ? W.netIds.get(P) : 1e9, idN = W.netIds.has(N) ? W.netIds.get(N) : 1e9 + 1;
      const PP = [], NN = [], addedLines = [];
      for (const [id, e] of newPts) {
        if (e.pair !== pair) continue;
        const pieces = piecesOf(e.pts, e.segW), nid = e.T.net === P ? idP : idN, li = C.layerIndex(e.T.layer);
        for (const q of pieces) {
          const c = C.makeContext(W, rules, {layer:e.T.layer, hw:q.width / 2, net:nid, netName:e.T.net, base:"any", dirs:8});
          const hit = C.pathHit(c, q.points, true);
          if (hit && !bad) bad = {id, reason:"Clearance to " + (W.own[hit.f] >= 0 ? W.owners[W.own[hit.f]]?.id ?? "copper" : W.netName(W.net[hit.f]) || "copper")};
          (e.T.net === P ? PP : NN).push({...q, layer:e.T.layer});
          addedLines.push({points:q.points, hw:q.width / 2, li, nid});
        }
        pieces.forEach((q, i) => {
          const pts = q.points.map(p => [C.round6(p[0]), C.round6(p[1])]);
          if (!i) modify.push(Math.abs(q.width - e.T.width) > 1e-9 ? {id, points:pts, width:q.width} : {id, points:pts});
          else add.push({id:idOf(), kind:"track", points:pts, width:q.width, layer:e.T.layer, net:e.T.net});
        });
      }
      const pg = PP.length && NN.length ? minGap(PP, NN).gap : Infinity;
      if (pg < minPairGap) minPairGap = pg;
      const need = Math.min(pGapUsed ?? Infinity, ...runs.map(r => rules.clearance(P, N, r.T.layer)), ...runs.map(r => Math.min(...r.segs.map(s => s.sep - (r.T.width + r.partner.width) / 2))));
      if (!bad && pg < Math.min(need, pGapUsed ?? need) - 1e-5) bad = {id:null, reason:"Pair gap " + Waffle.units.readout(pg, o.unit)};
      // Commit validated pair geometry to W.scene so subsequent pairs validate against its new position.
      for (const ln of addedLines) W.scene.addLine(ln.points, ln.hw, ln.li, ln.li, ln.nid);
    }
    W.scene.reset();
    if (bad && !o.force) return {add:[], remove:[], modify:[], failed:[...failed, bad], runs:totalRuns, gap:gapUsed, gapMode, gapModeName:GAP_MODE_NAMES[gapMode], ok:false, ms:now() - t0};
    return {add, remove:[], modify, failed:bad ? [...failed, bad] : failed, runs:totalRuns, gap:gapUsed, gapMode, gapModeName:GAP_MODE_NAMES[gapMode], pairGap:minPairGap, ok:!bad, ms:now() - t0};
  }
  // Smooths size steps on pair tracks: two collinear tracks of different width meeting
  // end to end get a taper, and short lateral jogs become 45° or S-curve transitions.
  function gloss(board, defs, o = {}) {
    const pair = pairOf(board, o), style = TRANSITIONS.includes(o.transition) ? o.transition : "mitered", steps = finite(o.taperSteps) ? Math.max(1, o.taperSteps | 0) : 3;
    const W = C.worldFor(board, defs, o), rules = C.rulesFor(board, o.rules, o.project, defs);
    const ids = o.ids && o.ids.length ? new Set(o.ids) : null;
    const nets = pair ? new Set([pair.positive, pair.negative]) : null;
    const allTracks = (board.items || []).filter(i => i.kind === "track" && Array.isArray(i.points) && i.points.length > 1);
    const tracks = allTracks.filter(i => !i.locked && !isArcTrack(i) && (!ids || ids.has(i.id)) && (!nets || nets.has(i.net)));
    const tracksByNetLayer = new Map();
    for (const t of allTracks) {
      if (!t.net) continue;
      const bk = t.net + "|" + t.layer;
      let bucket = tracksByNetLayer.get(bk);
      if (!bucket) tracksByNetLayer.set(bk, bucket = []);
      bucket.push(t);
    }
    const seedIds = new Set(tracks.map(t => t.id));
    const modify = new Map(), add = [], idOf = o.makeId || (() => Waffle.id()), key = p => Math.round(p[0] * 1e5) + "," + Math.round(p[1] * 1e5);
    const ptsOf = t => modify.get(t.id)?.points || t.points;
    W.scene.reset();
    const committed = new Map();
    let pairMap = null;
    const pairForNet = net => {
      if (!net) return null;
      if (pair && (net === pair.positive || net === pair.negative)) return pair;
      pairMap ||= pairIndex(board, o);
      return pairMap.get(net) || null;
    };
    const legal = (t, pts, width, oldPts) => {
      const ow = W.ownerById.get(t.id);
      const prev = ow != null ? (committed.get(ow) || {kind:"track", points:t.points, width:t.width, layer:t.layer, net:W.owners[ow].net}) : null;
      if (ow != null) W.scene.set(ow, {kind:"track", points:[[1e9, 1e9]], width:0, layer:t.layer, net:W.owners[ow].net});
      const nid = W.netIds.has(t.net) ? W.netIds.get(t.net) : 1e9;
      const c = C.makeContext(W, rules, {layer:t.layer, hw:width / 2, net:nid, netName:t.net || "", base:"any", dirs:8});
      const hit = C.pathHit(c, pts, true);
      let ok = !hit || W.own[hit.f] < 0;
      if (ok && t.net) {
        const tp = pairForNet(t.net);
        if (tp) {
          const dp = rules.diffPair(tp.positive, tp.negative, tp.name, t.layer);
          const needGap = finite(dp.minGap) ? dp.minGap : 0;
          if (needGap > 0) {
            const pNet = t.net === tp.positive ? tp.negative : tp.positive;
            const partnerTracks = tracksByNetLayer.get(pNet + "|" + t.layer);
            if (partnerTracks?.length) {
              const partnerPieces = partnerTracks.map(pt => ({points:ptsOf(pt), width:pt.width, layer:pt.layer}));
              const gNew = minGap([{points:pts, width, layer:t.layer}], partnerPieces).gap;
              const gOld = minGap([{points:oldPts, width, layer:t.layer}], partnerPieces).gap;
              if (gNew < Math.min(needGap, gOld) - 1e-6) ok = false;
            }
          }
        }
      }
      if (ow != null) W.scene.set(ow, prev);
      return ok;
    };
    // Lateral jogs inside one track.
    for (const t of tracks) {
      let pts = t.points.map(p => [p[0], p[1]]), changed = false;
      for (let i = 1; i + 2 < pts.length; i++) {
        const a = pts[i - 1], b = pts[i], c = pts[i + 1], d = pts[i + 2];
        const L1 = dist(a, b), Lj = dist(b, c), L2 = dist(c, d);
        if (L1 < 1e-9 || Lj < 1e-9 || L2 < 1e-9) continue;
        const u = [(b[0] - a[0]) / L1, (b[1] - a[1]) / L1], v = [(d[0] - c[0]) / L2, (d[1] - c[1]) / L2];
        if (u[0] * v[0] + u[1] * v[1] < 0.9999) continue;
        const nrm = [-u[1], u[0]], delta = (c[0] - b[0]) * nrm[0] + (c[1] - b[1]) * nrm[1], along = (c[0] - b[0]) * u[0] + (c[1] - b[1]) * u[1];
        if (Math.abs(delta) < 1e-6 || Lj > Math.max(4 * t.width, 1.5)) continue;
        const want = style === "rounded" ? 2.5 * Math.abs(delta) : style === "step" ? 0 : Math.abs(delta);
        if (style === "mitered" && Math.abs(along - Math.abs(delta)) < 1e-6) continue;
        if (style === "step") continue;
        const mid = along / 2, s0 = -want / 2 + mid, s1 = want / 2 + mid;
        if (s0 > 1e-9 || s1 < along - 1e-9 || L1 + s0 < 1e-6 || L2 - (s1 - along) < 1e-6) continue;
        const start = [b[0] + u[0] * s0, b[1] + u[1] * s0], n = style === "rounded" ? Math.max(6, steps + 3) : 1, ramp = [];
        for (let k = 0; k <= n; k++) { const f = k / n, g = ease(f, style); ramp.push([start[0] + u[0] * want * f + nrm[0] * delta * g, start[1] + u[1] * want * f + nrm[1] * delta * g]); }
        const next = simplify([...pts.slice(0, i), ...ramp, ...pts.slice(i + 2)]);
        if (!legal(t, next, t.width, pts)) continue;
        pts = next; changed = true;
      }
      if (changed) {
        const rounded = pts.map(p => [C.round6(p[0]), C.round6(p[1])]);
        modify.set(t.id, {id:t.id, points:rounded});
        const ow = W.ownerById.get(t.id);
        if (ow != null) {
          const g = {kind:"track", points:rounded, width:t.width, layer:t.layer, net:W.owners[ow].net};
          W.scene.set(ow, g); committed.set(ow, g);
        }
      }
    }
    // Width steps between two collinear tracks meeting end to end.
    // Index ALL tracks on the board to detect T-junctions, locked tracks, and arc tracks;
    // when `ids` is passed, allow single-track click-to-smooth by matching an abutting partner.
    const ends = new Map();
    for (const t of allTracks) { const p = ptsOf(t); for (const [e, q] of [[0, p[0]], [1, p[p.length - 1]]]) { const k = t.layer + "|" + key(q); if (!ends.has(k)) ends.set(k, []); ends.get(k).push({t, e}); } }
    for (const [k, list] of ends) {
      if (list.length !== 2) continue;
      const [x, y] = list;
      if (x.t === y.t || x.t.net !== y.t.net || x.t.locked || y.t.locked || isArcTrack(x.t) || isArcTrack(y.t)) continue;
      if (nets && !nets.has(x.t.net)) continue;
      if (ids && !seedIds.has(x.t.id) && !seedIds.has(y.t.id)) continue;
      if (Math.abs(x.t.width - y.t.width) < 1e-9 || style === "step") continue;
      const wide = x.t.width > y.t.width ? x : y, narrow = wide === x ? y : x;
      let wp = ptsOf(wide.t).map(p => [p[0], p[1]]); if (wide.e === 0) wp.reverse();
      let np = ptsOf(narrow.t); if (narrow.e === 1) np = np.slice().reverse();
      const J = wp[wp.length - 1], A = wp[wp.length - 2], B = np[1], La = dist(A, J), Lb = dist(J, B);
      if (La < 1e-6 || Lb < 1e-6) continue;
      if ((J[0] - A[0]) * (B[0] - J[0]) + (J[1] - A[1]) * (B[1] - J[1]) < 0.999 * La * Lb) continue;
      // Reject junctions with a pad, via, or third track touching J on this layer.
      if (!C.junctionClear(W, J, C.layerIndex(wide.t.layer), [wide.t, narrow.t])) continue;
      const dw = (wide.t.width - narrow.t.width) / 2, L = Math.min(La * 0.45, Math.max(dw, 0.01) * (style === "rounded" ? 2.5 : 1) * 2);
      const u = [(J[0] - A[0]) / La, (J[1] - A[1]) / La], n = style === "rounded" ? Math.max(4, steps) : steps;
      const cut = [J[0] - u[0] * L, J[1] - u[1] * L];
      const wNew = [...wp.slice(0, -1), cut];
      if (wide.e === 0) wNew.reverse();
      modify.set(wide.t.id, {id:wide.t.id, points:wNew.map(p => [C.round6(p[0]), C.round6(p[1])])});
      for (let i = 0; i < n; i++) {
        const f0 = i / n, f1 = (i + 1) / n, g = ease((i + 0.5) / n, style);
        const p0 = [cut[0] + u[0] * L * f0, cut[1] + u[1] * L * f0], p1 = [cut[0] + u[0] * L * f1, cut[1] + u[1] * L * f1];
        add.push({id:idOf(), kind:"track", points:[p0, p1].map(p => [C.round6(p[0]), C.round6(p[1])]), width:qw(wide.t.width - (wide.t.width - narrow.t.width) * g), layer:wide.t.layer, net:wide.t.net});
      }
      void k;
    }
    W.scene.reset();
    return {add, remove:[], modify:[...modify.values()], transition:style};
  }
  return Object.freeze({begin, pairs, find, offset, bendSkew, retrace, gloss, sizeProfile, offsetVar, shiftPolyline,
    transitions:TRANSITIONS.slice(), transitionNames:TRANSITION_NAMES, gapModes:GAP_MODES.slice(), gapModeNames:GAP_MODE_NAMES, statusNames:STATUS_NAMES});
})();
