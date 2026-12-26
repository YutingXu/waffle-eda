"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Same-Net Clearance (rules.js type `sameNetClearance`): minimum edge-to-edge gap
// between non-touching copper features of the SAME named net on overlapping copper
// layers. Connected same-net copper (gap <= EPS) and outgoing segments moving away
// from a bridged pad/via/arc are excluded; genuine near-misses (EPS < gap < need)
// are reported.
globalThis.WaffleSameNetClearance = (() => {
  const G = globalThis;
  const kit = () => G.WaffleRules?.kit;
  const isTrackLike = k => k === "track" || k === "arc";
  const spansOverlap = (a, b) => a.span[1] >= b.span[0] && b.span[1] >= a.span[0];
  const grow = (b, d) => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
  const boxGapExceeds = (a, b, need) =>
    a[0] - b[2] >= need || b[0] - a[2] >= need || a[1] - b[3] >= need || b[1] - a[3] >= need;
  const featureKey = f => f.id + "\u0002" + (f._snSub ?? "") + "\u0002" + (f._snSeg ?? 0);
  const pairKey = (a, b) => {
    const ka = a.id + "\u0002" + (a._snSub ?? ""), kb = b.id + "\u0002" + (b._snSub ?? "");
    return ka < kb ? ka + "\u0001" + kb : kb + "\u0001" + ka;
  };
  const reachOf = (K, rules) => Math.max(0, ...(rules || []).map(K.clearanceMax).filter(Number.isFinite));

  function tagFeatures(copper) {
    const byObj = new Map(), subByItem = new Map(), out = [];
    for (const f of copper) {
      if (!f.net) continue;
      let list = byObj.get(f.obj);
      if (!list) byObj.set(f.obj, list = []);
      list.push(f);
      out.push(f);
    }
    for (const list of byObj.values()) {
      const first = list[0];
      const sub = first.padIndex != null ? "p" + first.padIndex : "s" + (subByItem.set(first.id, (subByItem.get(first.id) || 0) + 1), subByItem.get(first.id) - 1);
      for (let i = 0; i < list.length; i++) { list[i]._snSeg = i; list[i]._snCount = list.length; list[i]._snSub = sub; }
    }
    return out;
  }

  // The same-net copper by box, for the outgoing-continuation walk.
  function createIndex(features) {
    const spatial = G.WaffleSpatial.create([], f => f.box, 2);
    for (const f of features) spatial.insert(f, 0);
    return {query: box => spatial.query(box)};
  }

  // True when `seg` moves strictly AWAY from `target` (both immediately and at reach)
  // and a bounded strictly-monotonic chain of same-net copper bridges its near end to `target`.
  function isOutgoingContinuation(K, seg, target, g, need, queryLocal) {
    if (!isTrackLike(seg.kind) || !Array.isArray(seg.core) || seg.core.length !== 2) return false;
    const EPS = K.EPS, [p0, p1] = seg.core, r = seg.radius || 0;
    const f0 = K.feature({}, [p0], r), f1 = K.feature({}, [p1], r);
    const d0 = K.pieceGap(f0, target, g.d + EPS * 4).d, d1 = K.pieceGap(f1, target, g.d + EPS * 4).d;
    const [endPt, otherPt, endFeat] = d0 <= g.d + EPS * 2 && d0 <= d1 ? [p0, p1, f0] : d1 <= g.d + EPS * 2 ? [p1, p0, f1] : [];
    if (!endPt) return false;

    const dx = otherPt[0] - endPt[0], dy = otherPt[1] - endPt[1], len = Math.hypot(dx, dy);
    if (len <= EPS) return false;
    const sFar = Math.min(len, Math.max(need, r, 0.05));
    const sNear = Math.min(sFar, Math.max(EPS * 100, Math.min(r, need) * 0.25, 0.02));
    const movesAway = step => K.pieceGap(K.feature({}, [[endPt[0] + dx * (step / len), endPt[1] + dy * (step / len)]], r), target, g.d + step + EPS).d > g.d + Math.max(EPS * 2, step * 0.25);
    if (!movesAway(sNear) || (sFar > sNear + EPS && !movesAway(sFar))) return false;

    const visited = new Set([seg]);
    const queue = [{pt: endPt, feat: endFeat, dist: g.d, rad: r, hops: 0}];
    for (let q = 0; q < queue.length; q++) {
      const cur = queue[q];
      for (const c of queryLocal(grow([cur.pt[0], cur.pt[1], cur.pt[0], cur.pt[1]], cur.rad + EPS * 4))) {
        if (c === target || visited.has(c) || c.net !== seg.net || !spansOverlap(c, seg) || !spansOverlap(c, target)) continue;
        if (K.pieceGap(cur.feat, c, EPS * 2).d > EPS * 2) continue;
        if (!boxGapExceeds(c.box, target.box, EPS * 4) && K.pieceGap(c, target, EPS * 2).d <= EPS * 2) return true;
        visited.add(c);
        if (cur.hops + 1 >= 16 || !isTrackLike(c.kind) || !Array.isArray(c.core) || c.core.length !== 2) continue;
        const cr = c.radius || 0;
        for (const nextPt of c.core) {
          if (Math.hypot(nextPt[0] - cur.pt[0], nextPt[1] - cur.pt[1]) <= EPS) continue;
          const nf = K.feature({}, [nextPt], cr), nd = K.pieceGap(nf, target, cur.dist).d;
          if (nd < cur.dist - EPS) queue.push({pt: nextPt, feat: nf, dist: nd, rad: cr, hops: cur.hops + 1});
        }
      }
    }
    return false;
  }

  function evaluatePair(K, compiled, rawA, rawB, queryLocal) {
    if (rawA === rawB || !rawA.net || rawA.net !== rawB.net || !spansOverlap(rawA, rawB)) return null;
    const [a, b] = featureKey(rawA) <= featureKey(rawB) ? [rawA, rawB] : [rawB, rawA];
    const r = compiled.pair("sameNetClearance", a, b);
    if (!r) return null;
    if (a.id === b.id) {
      if (isTrackLike(a.kind) && isTrackLike(b.kind) && a._snSub === b._snSub) {
        if (r.checkSameTrack === false) return null;
        const diff = Math.abs((a._snSeg ?? 0) - (b._snSeg ?? 0));
        if (diff <= 1 || (a.item?.closed && diff === (a._snCount ?? 0) - 1)) return null;
      } else if (a.kind === "pad" && b.kind === "pad" && a._snSub !== b._snSub) {
        if (r.ignoreFootprintPadPairs !== false) return null;
      } else return null;
    }
    const need = K.clearanceGap(r, a.ck, b.ck);
    if (!(need > 0) || boxGapExceeds(a.box, b.box, need)) return null;
    const least = compiled.least(need), g = K.pieceGap(a, b, least), EPS = K.EPS;
    if (g.d <= EPS || g.d + EPS >= least) return null;
    if (queryLocal && (isOutgoingContinuation(K, a, b, g, need, queryLocal) || isOutgoingContinuation(K, b, a, g, need, queryLocal))) return null;
    return {
      r, ...Waffle.about(a, b), title: a.label + " ↔ " + b.label + " (same net)", what: "Same-net clearance",
      actual: g.d, required: need, limit: "min", at: g.at || a.at, otherAt: g.at || b.at, subject: K.subjectNets(a),
      ...(r.objects ? {kinds: [a.ck, b.ck]} : null)
    };
  }

  function drc(doc, defs, ctx) {
    const K = kit(), rules = ctx.R?.byType?.sameNetClearance || [];
    const reach = K && rules.length ? reachOf(K, rules) : 0;
    if (!(reach > 0)) return 0;
    const F = tagFeatures(ctx.geo?.copper || []);
    if (F.length < 2) return 0;
    let index = null;
    const queryLocal = box => (index ??= createIndex(F)).query(box);
    const found = new Map();
    const candidates = K.pairs(F, reach, (a, b) => {
      if (a.net !== b.net || !spansOverlap(a, b)) return;
      const v = evaluatePair(K, ctx.R, a, b, queryLocal);
      if (!v) return;
      const pk = pairKey(a, b), prev = found.get(pk);
      if (!prev || v.actual < prev.actual) found.set(pk, v);
    });
    for (const {r, ...v} of found.values()) ctx.flag(r, v);
    return candidates;
  }

  function check(doc, defs, rules, opts = {}) {
    const Rl = G.WaffleRules;
    if (!Rl) throw Error("Design rules (rules.js) are not loaded.");
    return Rl.drc(doc, defs, rules ?? Rl.effective(doc, opts.project), {...opts, types: ["sameNetClearance"]});
  }

  return Object.freeze({drc, check});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSameNetClearance;
