"use strict";
// Parallel Segment rule (Altium ParallelSegment): a crosstalk screen, not a simulation.
// Track segments of different nets (rule scope 1 × scope 2) that run parallel with an edge gap at
// or below the rule's parallel gap may do so for at most the parallel limit: per segment pair, or
// summed per net pair ("Sum per net pair"). Layer checking: the same copper layer, broadside on
// adjacent copper layers (lateral edge gap), or both.
//
//   scan(doc, defs, {rules, pick(a, b) -> rule|null, adjacent(l1, l2)}) -> [{a, b, length, gap, relation, at, rule}]
//   drc(doc, defs, {R, rules, flag, notes}) -> candidate pairs examined (rules.js)
// DOM-free; a uniform grid limits the pairs examined.
globalThis.WaffleParallelSegment = (() => {
  const EPS = 1e-6, COS_MAX = Math.cos(2 * Math.PI / 180); // parallel within 2°
  const r4 = v => Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const copperRank = name => name === "Top" ? 0 : name === "Bottom" ? 10000 : (/^Inner (\d+)$/.exec(name || "") || [])[1] != null ? +/^Inner (\d+)$/.exec(name)[1] : null;
  function layerOrder(doc, defs) {
    try {
      const S = globalThis.WaffleStackup, st = S?.get?.(doc, defs);
      const keys = st?.layers?.filter(l => S.isCopper ? S.isCopper(l) : l.type === "Signal" || l.type === "Plane").map(l => l.key).filter(Boolean);
      if (keys?.length) return new Map(keys.map((k, i) => [k, i]));
    } catch { /* fall back to names */ }
    const used = [...new Set((doc.items || []).filter(i => i.kind === "track").map(i => i.layer || "Top"))].filter(l => copperRank(l) != null).sort((a, b) => copperRank(a) - copperRank(b));
    return new Map(used.map((k, i) => [k, i]));
  }
  function segments(doc, nets) {
    const out = [];
    for (const t of doc.items || []) {
      if (t.kind !== "track" || !t.net || !nets.has(t.net) || t.keepout || t.fill) continue;
      const {points} = t;
      if (!Array.isArray(points)) continue;
      for (let k = 1; k < points.length; k++) {
        const a = points[k - 1], b = points[k], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (L > EPS) out.push({id: t.id, net: t.net, layer: t.layer || "Top", w: +t.width || .15, a, b, L, ux: (b[0] - a[0]) / L, uy: (b[1] - a[1]) / L});
      }
    }
    return out;
  }
  // Overlap length and centre-line separation of two near-parallel segments, or null.
  function parallel(s, t) {
    const dot = s.ux * t.ux + s.uy * t.uy;
    if (Math.abs(dot) < COS_MAX) return null;
    const pa = (t.a[0] - s.a[0]) * s.ux + (t.a[1] - s.a[1]) * s.uy, pb = (t.b[0] - s.a[0]) * s.ux + (t.b[1] - s.a[1]) * s.uy;
    const lo = Math.max(0, Math.min(pa, pb)), hi = Math.min(s.L, Math.max(pa, pb));
    if (hi - lo <= EPS) return null;
    const mid = (lo + hi) / 2, mx = s.a[0] + s.ux * mid, my = s.a[1] + s.uy * mid;
    // Perpendicular distance from the overlap midpoint to t's line.
    const sep = Math.abs((mx - t.a[0]) * t.uy - (my - t.a[1]) * t.ux);
    return {length: hi - lo, sep, at: [mx, my]};
  }
  function scan(doc, defs, o) {
    const nets = new Set(); for (const i of doc.items || []) if (i.kind === "track" && i.net) nets.add(i.net);
    const segs = segments(doc, nets), order = layerOrder(o.scopeDoc || doc, defs);
    const n = segs.length;
    if (n < 2) { const empty = []; empty.candidates = 0; return empty; }
    let reach = 0;
    for (const r of o.rules || []) { const g = +r?.gap; if (Number.isFinite(g) && g > reach) reach = g; }
    // Angle-bucketed rotated-frame sweep: two segments within 2° (COS_MAX) always fall in the
    // same or adjacent 180°/89 (~2.022°) bin. Within each bin or adjacent bin pair, Cauchy-Schwarz
    // guarantees |m·n - q·n| <= |m - q| <= (reach + EPS + (w1+w2)/2) / COS_MAX along any axis.
    const BINS = 89, BIN = Math.PI / BINS, INV_COS = 1 / COS_MAX, HALF_INV = 0.5 * INV_COS;
    const maxGap = (reach + EPS) * INV_COS + EPS;
    const buckets = Array.from({length: BINS}, () => []);
    for (let i = 0; i < n; i++) {
      const s = segs[i];
      let th = Math.atan2(s.uy, s.ux);
      if (th < 0) th += Math.PI;
      if (th >= Math.PI) th = 0;
      buckets[Math.min(BINS - 1, Math.floor(th / BIN))].push(i);
    }
    const rows = [];
    let candidates = 0;
    const checkPair = (aIdx, bIdx) => {
      const i = aIdx < bIdx ? aIdx : bIdx, j = aIdx < bIdx ? bIdx : aIdx, s = segs[i], t = segs[j];
      if (s.net === t.net) return;
      const li = order.get(s.layer), lj = order.get(t.layer);
      const relation = s.layer === t.layer ? "same" : li != null && lj != null && Math.abs(li - lj) === 1 ? "adjacent" : null;
      if (!relation) return;
      const rule = o.pick(s, t, relation); if (!rule) return;
      candidates++;
      const pr = parallel(s, t); if (!pr) return;
      const gap = Math.max(0, pr.sep - (s.w + t.w) / 2);
      if (gap > rule.gap + EPS) return;
      rows.push([i, j, {a: s, b: t, length: pr.length, gap, relation, at: pr.at, rule}]);
    };
    const project = (indices, tx, ty) => {
      const nx = -ty, ny = tx, out = new Array(indices.length);
      for (let k = 0; k < indices.length; k++) {
        const idx = indices[k], s = segs[idx], pad = s.w * HALF_INV;
        const u0 = s.a[0] * tx + s.a[1] * ty, u1 = s.b[0] * tx + s.b[1] * ty;
        const v0 = s.a[0] * nx + s.a[1] * ny, v1 = s.b[0] * nx + s.b[1] * ny;
        out[k] = {
          idx,
          uLo: (u0 < u1 ? u0 : u1) - pad, uHi: (u0 > u1 ? u0 : u1) + pad,
          vLo: (v0 < v1 ? v0 : v1) - pad, vHi: (v0 > v1 ? v0 : v1) + pad
        };
      }
      return out;
    };
    // Pick the tighter sweep axis (cross-track v for parallel buses, along-track u for collinear chains).
    const sweepKeys = lists => {
      let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity, uSum = 0, vSum = 0, tot = 0;
      for (const list of lists) for (let k = 0; k < list.length; k++) {
        const p = list[k]; tot++;
        if (p.uLo < uMin) uMin = p.uLo; if (p.uHi > uMax) uMax = p.uHi;
        if (p.vLo < vMin) vMin = p.vLo; if (p.vHi > vMax) vMax = p.vHi;
        uSum += p.uHi - p.uLo; vSum += p.vHi - p.vLo;
      }
      const useV = (vSum / tot + maxGap) / Math.max(1e-9, vMax - vMin) <= (uSum / tot + maxGap) / Math.max(1e-9, uMax - uMin);
      return useV ? ["vLo", "vHi", "uLo", "uHi"] : ["uLo", "uHi", "vLo", "vHi"];
    };
    const sweepStep = (p, opp, own, loK, hiK, oLoK, oHiK) => {
      const cut = p[loK] - maxGap, oLo = p[oLoK] - maxGap, oHi = p[oHiK] + maxGap;
      let w = 0;
      for (let k = 0; k < opp.length; k++) {
        const q = opp[k];
        if (q[hiK] < cut) continue;
        opp[w++] = q;
        if (q[oHiK] >= oLo && q[oLoK] <= oHi) checkPair(p.idx, q.idx);
      }
      opp.length = w;
      own.push(p);
    };
    const sweepSelf = list => {
      if (list.length < 2) return;
      const [loK, hiK, oLoK, oHiK] = sweepKeys([list]), active = [];
      list.sort((a, b) => a[loK] - b[loK]);
      for (let k = 0; k < list.length; k++) sweepStep(list[k], active, active, loK, hiK, oLoK, oHiK);
    };
    const sweepCross = (listA, listB) => {
      if (!listA.length || !listB.length) return;
      const [loK, hiK, oLoK, oHiK] = sweepKeys([listA, listB]), actA = [], actB = [];
      listA.sort((a, b) => a[loK] - b[loK]);
      listB.sort((a, b) => a[loK] - b[loK]);
      let ia = 0, ib = 0;
      while (ia < listA.length && ib < listB.length) {
        if (listA[ia][loK] <= listB[ib][loK]) sweepStep(listA[ia++], actB, actA, loK, hiK, oLoK, oHiK);
        else sweepStep(listB[ib++], actA, actB, loK, hiK, oLoK, oHiK);
      }
      while (ia < listA.length) sweepStep(listA[ia++], actB, actA, loK, hiK, oLoK, oHiK);
      while (ib < listB.length) sweepStep(listB[ib++], actA, actB, loK, hiK, oLoK, oHiK);
    };
    for (let b = 0; b < BINS; b++) {
      const aIds = buckets[b];
      if (!aIds.length) continue;
      if (aIds.length >= 2) {
        const ref = segs[aIds[aIds.length >> 1]];
        sweepSelf(project(aIds, ref.ux, ref.uy));
      }
      const bIds = buckets[(b + 1) % BINS];
      if (bIds.length) {
        const phi = (b + 1) * BIN, tx = Math.cos(phi), ty = Math.sin(phi);
        sweepCross(project(aIds, tx, ty), project(bIds, tx, ty));
      }
    }
    rows.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const out = rows.map(r => r[2]);
    out.candidates = candidates;
    return out;
  }
  function drc(doc, defs, {R, rules, flag, scopeDoc}) {
    const ok = (r, rel) => r.layers === "both" || r.layers === rel || (!r.layers && rel === "same");
    const pick = (s, t, rel) => { const r = R.pair("parallelSegment", {net: s.net, layer: s.layer}, {net: t.net, layer: t.layer}); return r && ok(r, rel) ? r : null; };
    const hits = scan(doc, defs, {rules, pick, scopeDoc});
    const sums = new Map();
    for (const h of hits) {
      const r = h.rule;
      if (r.accumulate) {
        const k = r.id + "\u0001" + [h.a.net, h.b.net].sort().join("\u0001") + "\u0001" + h.relation;
        const e = sums.get(k) || {r, a: h.a, b: h.b, length: 0, gap: Infinity, relation: h.relation, at: h.at};
        e.length += h.length; if (h.gap < e.gap) { e.gap = h.gap; e.at = h.at; } sums.set(k, e);
      } else if (h.length > R.most(r.limit, EPS) + EPS) report(flag, r, h);
    }
    for (const e of sums.values()) if (e.length > R.most(e.r.limit, EPS) + EPS) report(flag, e.r, e, true);
    return hits.candidates || 0;
  }
  function report(flag, r, h, sum) {
    const where = h.relation === "same" ? h.a.layer : h.a.layer + " / " + h.b.layer;
    flag(r, {id: h.a.id, otherId: h.b.id, title: "Net " + h.a.net + " ↔ " + h.b.net + " (" + where + ")", what: "Parallel length",
      detail: [sum ? "Summed parallel run " : "Parallel run ", h.length, " at a gap of ", h.gap, (h.relation === "adjacent" ? " (broadside)" : "") + "; limit ", r.limit, " below ", r.gap, ". Increase the spacing or shorten the shared run."],
      actual: h.length, required: r.limit, limit: "max", at: h.at, otherAt: h.at, gap: h.gap, relation: h.relation});
  }
  return Object.freeze({scan, parallel, drc, layerOrder});
})();
